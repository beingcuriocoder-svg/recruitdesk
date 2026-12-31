const express = require("express");
const { z } = require("zod");
const { getExportCostPaise, listPacks } = require("../config/packs");
const {
  renderExportArtifact,
  signDownloadToken,
  verifyDownloadToken,
} = require("../services/exporter");

const CommitExportSchema = z.object({
  export_id: z.string().uuid(),
  run_id: z.string().uuid().optional().nullable(),
  docId: z.string().uuid().optional().nullable(),
  layout_id: z.string().uuid().optional().nullable(),
  format: z.enum(["pdf", "docx", "html", "txt"]),
  html: z.string().max(350_000).optional(),
  htmlSnapshot: z.string().max(350_000).optional().nullable(),
  plain_text: z.string().max(150_000).optional(),
  editedResumeText: z.string().max(150_000).optional(),
  editedResumeLines: z.array(z.string().max(5000)).max(2000).optional(),
  appliedPatches: z.array(z.any()).max(500).optional(),
});

function createExportsRouter({ db, env, layoutStore }) {
  const router = express.Router();
  const billingBypassed = Boolean(env.billingDisabled || env.trialMode);
  // Holds trial-mode artifacts without mutating export_ledger or wallets so billing can be re-attached cleanly later.
  const trialExports = new Map();

  // Authenticated idempotent commit endpoint (bypasses 402 wallet blocks when BILLING_DISABLED / TRIAL_MODE is active)
  function commitHandler() {
    return async (req, res, next) => {
      try {
        const body = CommitExportSchema.parse(req.body || {});
        const costPaise = getExportCostPaise(body.format);
        if (!costPaise) {
          return res.status(400).json({ error: `Unsupported format: ${body.format}` });
        }

        if (billingBypassed) {
          const existingTrial = trialExports.get(body.export_id);
          if (existingTrial) {
            if (existingTrial.org_id !== req.auth.org_id) {
              return res.status(403).json({ error: "export_id belongs to another organization." });
            }
            const token = signDownloadToken({
              exportId: existingTrial.export_id,
              orgId: req.auth.org_id,
              secret: env.exportSigningSecret,
            });
            return res.status(200).json({
              export_id: existingTrial.export_id,
              replay: true,
              billing_disabled: true,
              format: existingTrial.format,
              cost_paise: 0,
              content_sha256: existingTrial.content_sha256,
              download_url: `/api/exports/${existingTrial.export_id}/download?token=${encodeURIComponent(token)}`,
            });
          }

          const effectiveText =
            body.editedResumeText && body.editedResumeText.trim()
              ? body.editedResumeText
              : body.plain_text;
          const effectiveDocId = body.docId || body.layout_id || null;
          const layoutEntry = layoutStore && effectiveDocId ? layoutStore.get(effectiveDocId, req.auth.org_id) : null;
          const artifact = await renderExportArtifact({
            format: body.format,
            html: body.htmlSnapshot ? body.htmlSnapshot : body.editedResumeText && body.editedResumeText.trim() ? undefined : body.html,
            htmlSnapshot: body.htmlSnapshot || undefined,
            plainText: effectiveText,
            layoutEntry,
            editedResumeLines: body.editedResumeLines,
            appliedPatches: body.appliedPatches,
          });

          const trialRow = {
            export_id: body.export_id,
            org_id: req.auth.org_id,
            user_id: req.auth.user_id,
            run_id: body.run_id || null,
            format: body.format,
            cost_paise: 0,
            status: "committed",
            content_sha256: artifact.contentSha256,
            artifact_content_type: artifact.contentType,
            artifact_filename: artifact.filename,
            artifact_bytes: artifact.bytes,
            created_at: new Date().toISOString(),
          };
          trialExports.set(body.export_id, trialRow);

          const token = signDownloadToken({
            exportId: trialRow.export_id,
            orgId: req.auth.org_id,
            secret: env.exportSigningSecret,
          });

          return res.status(200).json({
            export_id: trialRow.export_id,
            replay: false,
            billing_disabled: true,
            format: trialRow.format,
            cost_paise: 0,
            layout_mode: artifact.layoutMode,
            layout_note: artifact.layoutNote,
            content_sha256: trialRow.content_sha256,
            download_url: `/api/exports/${trialRow.export_id}/download?token=${encodeURIComponent(token)}`,
          });
        }

        // Fast-path replay check before rendering (still re-checked inside DB TX for concurrency safety)
        const existing = await db.getExport(body.export_id, req.auth.org_id);
        if (existing) {
          const wallet = await db.getWallet(req.auth.org_id);
          const token = signDownloadToken({
            exportId: existing.export_id,
            orgId: req.auth.org_id,
            secret: env.exportSigningSecret,
          });
          return res.status(200).json({
            export_id: existing.export_id,
            replay: true,
            format: existing.format,
            cost_paise: existing.cost_paise,
            balance_paise: wallet?.balance_paise ?? 0,
            download_url: `/api/exports/${existing.export_id}/download?token=${encodeURIComponent(token)}`,
          });
        }

        const effectiveText =
          body.editedResumeText && body.editedResumeText.trim()
            ? body.editedResumeText
            : body.plain_text;
        const effectiveDocId = body.docId || body.layout_id || null;
        const layoutEntry = layoutStore && effectiveDocId ? layoutStore.get(effectiveDocId, req.auth.org_id) : null;
        const artifact = await renderExportArtifact({
          format: body.format,
          html: body.htmlSnapshot ? body.htmlSnapshot : body.editedResumeText && body.editedResumeText.trim() ? undefined : body.html,
          htmlSnapshot: body.htmlSnapshot || undefined,
          plainText: effectiveText,
          layoutEntry,
          editedResumeLines: body.editedResumeLines,
          appliedPatches: body.appliedPatches,
        });

        const txResult = await db.commitExport({
          exportId: body.export_id,
          orgId: req.auth.org_id,
          userId: req.auth.user_id,
          runId: body.run_id || null,
          format: body.format,
          costPaise,
          contentSha256: artifact.contentSha256,
          artifactContentType: artifact.contentType,
          artifactFilename: artifact.filename,
          artifactBytes: artifact.bytes,
        });

        if (txResult.status === "forbidden") {
          return res.status(403).json({ error: "export_id belongs to another organization." });
        }

        if (txResult.status === "frozen") {
          return res.status(403).json({
            error: "Wallet is frozen (e.g., due to a refund exceeding available credits). Please contact support or top up.",
            balance_paise: txResult.wallet?.balance_paise ?? 0,
          });
        }

        if (txResult.status === "insufficient_funds") {
          return res.status(402).json({
            error: "Insufficient credit balance for export.",
            export_id: body.export_id,
            required_paise: costPaise,
            balance_paise: txResult.wallet.balance_paise,
            shortfall_paise: costPaise - txResult.wallet.balance_paise,
            packs: listPacks(),
          });
        }

        const token = signDownloadToken({
          exportId: txResult.exportRow.export_id,
          orgId: req.auth.org_id,
          secret: env.exportSigningSecret,
        });

        return res.status(200).json({
          export_id: txResult.exportRow.export_id,
          replay: txResult.status === "replay",
          format: txResult.exportRow.format,
          cost_paise: txResult.exportRow.cost_paise,
          balance_paise: txResult.wallet.balance_paise,
          layout_mode: artifact.layoutMode,
          layout_note: artifact.layoutNote,
          content_sha256: txResult.exportRow.content_sha256,
          download_url: `/api/exports/${txResult.exportRow.export_id}/download?token=${encodeURIComponent(token)}`,
        });
      } catch (err) {
        if (err.name === "ZodError") return res.status(400).json({ error: "Invalid export request.", details: err.errors });
        return next(err);
      }
    };
  }

  // Signed download endpoint (no Bearer header required when valid HMAC token is provided)
  function downloadHandler() {
    return async (req, res, next) => {
      try {
        const exportId = req.params.exportId;
        const token = req.query.token;
        const row = (billingBypassed ? trialExports.get(exportId) : null) || (await db.getExport(exportId));
        if (!row) {
          return res.status(404).json({ error: "Export not found." });
        }

        const tokenValid = verifyDownloadToken({
          exportId,
          orgId: row.org_id,
          token,
          secret: env.exportSigningSecret,
        });
        const memberAuthorized = req.auth && req.auth.org_id === row.org_id;

        if (!tokenValid && !memberAuthorized) {
          return res.status(401).json({ error: "Valid download token required." });
        }

        res.setHeader("Content-Type", row.artifact_content_type || "application/octet-stream");
        res.setHeader("Content-Disposition", `attachment; filename="${row.artifact_filename || "tailored_resume"}"`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        return res.send(Buffer.from(row.artifact_bytes));
      } catch (err) {
        return next(err);
      }
    };
  }

  router.post("/commit", commitHandler());
  router.get("/:exportId/download", downloadHandler());

  return { router, commitHandler, downloadHandler };
}

module.exports = { createExportsRouter };
