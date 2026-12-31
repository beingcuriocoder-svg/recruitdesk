const express = require("express");
const multer = require("multer");
const { z } = require("zod");
const { parseUploadedFile } = require("../services/parser");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB cap
});

const IndexBodySchema = z.object({
  run_id: z.string().uuid().optional(),
  resume_text: z.string().max(120_000).optional(),
  lines: z.array(z.string().max(5000)).max(2000).optional(),
  htmlSnapshot: z.string().max(350_000).optional().nullable(),
});

const ParseJdBodySchema = z.object({
  run_id: z.string().uuid().optional(),
  jd_text: z.string().min(1).max(60_000),
});

const ReconcileBodySchema = z.object({
  run_id: z.string().uuid().optional(),
  docId: z.string().uuid().optional().nullable(),
  nodeMap: z.record(z.any()).optional().nullable(),
  htmlSnapshot: z.string().max(350_000).optional().nullable(),
  resume_text: z.string().max(120_000).optional(),
  jd_text: z.string().max(60_000).optional(),
  forceRefresh: z.boolean().optional().default(false),
  passMode: z.enum(["full", "new_gaps", "minor_edits"]).optional().default("full"),
  passNumber: z.number().int().min(1).max(10).optional().default(1),
  currentResumeLines: z.array(z.string().max(5000)).max(2000).optional(),
});

const PolishBodySchema = z.object({
  run_id: z.string().uuid(),
  line_id: z.string().min(1).max(20),
  line_text: z.string().max(5000).optional(),
  jd_context: z.string().max(12_000).optional(),
});

function createAiRouter({ pipeline, rateLimiter, layoutStore }) {
  const router = express.Router();

  // Line-preserving upload parser for .DOCX, .PDF, .TXT — stores layoutSnapshot & original .DOCX buffer
  router.post("/parse-file", upload.single("file"), async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded (field name: 'file')." });
      }
      const parsed = await parseUploadedFile({
        buffer: req.file.buffer,
        originalname: req.file.originalname,
      });
      const docId = layoutStore
        ? layoutStore.save({
            orgId: req.auth?.org_id,
            sourceType: parsed.sourceType,
            mimeType: parsed.mimeType || req.file.mimetype,
            ext: parsed.ext,
            originalBuffer: req.file.buffer,
            layoutSnapshot: parsed.layoutSnapshot,
            nodeMap: parsed.nodeMap,
          })
        : null;
      return res.json({
        ...parsed,
        docId,
        layout_id: docId,
      });
    } catch (err) {
      return next(err);
    }
  });

  // Step 1: Index Resume (deterministic line_id assignment + Gemini annotation)
  router.post("/index-resume", rateLimiter, async (req, res, next) => {
    try {
      const body = IndexBodySchema.parse(req.body || {});
      const result = await pipeline.indexResume({
        orgId: req.auth.org_id,
        userId: req.auth.user_id,
        runId: body.run_id,
        resumeText: body.resume_text,
        lines: body.lines,
        htmlSnapshot: body.htmlSnapshot || null,
      });
      return res.json(result);
    } catch (err) {
      if (err.name === "ZodError") return res.status(400).json({ error: "Invalid request payload.", details: err.errors });
      return next(err);
    }
  });

  // Step 2: Parse JD Demands
  router.post("/parse-jd", rateLimiter, async (req, res, next) => {
    try {
      const body = ParseJdBodySchema.parse(req.body || {});
      const result = await pipeline.parseJd({
        orgId: req.auth.org_id,
        userId: req.auth.user_id,
        runId: body.run_id,
        jdText: body.jd_text,
      });
      return res.json(result);
    } catch (err) {
      if (err.name === "ZodError") return res.status(400).json({ error: "Invalid request payload.", details: err.errors });
      return next(err);
    }
  });

  // Step 3: Supply-Demand Gap & Timeline Guardrails
  router.post("/reconcile-gap", rateLimiter, async (req, res, next) => {
    try {
      const body = ReconcileBodySchema.parse(req.body || {});
      const vaultEntry = layoutStore && body.docId ? layoutStore.get(body.docId, req.auth.org_id) : null;
      const result = await pipeline.reconcileGap({
        orgId: req.auth.org_id,
        userId: req.auth.user_id,
        runId: body.run_id,
        docId: body.docId || null,
        nodeMap: body.nodeMap || vaultEntry?.node_map || null,
        htmlSnapshot: body.htmlSnapshot || null,
        resumeText: body.resume_text,
        jdText: body.jd_text,
        forceRefresh: body.forceRefresh,
        passMode: body.passMode,
        passNumber: body.passNumber,
        currentResumeLines: body.currentResumeLines,
      });
      return res.json(result);
    } catch (err) {
      if (err.name === "ZodError") return res.status(400).json({ error: "Invalid request payload.", details: err.errors });
      return next(err);
    }
  });

  // Optional single-line rewrite bounded to server-authoritative start_year / end_year
  router.post("/polish-line", rateLimiter, async (req, res, next) => {
    try {
      const body = PolishBodySchema.parse(req.body || {});
      const result = await pipeline.polishLine({
        orgId: req.auth.org_id,
        runId: body.run_id,
        lineId: body.line_id,
        lineText: body.line_text,
        jdContext: body.jd_context,
      });
      return res.json(result);
    } catch (err) {
      if (err.name === "ZodError") return res.status(400).json({ error: "Invalid request payload.", details: err.errors });
      return next(err);
    }
  });

  return router;
}

module.exports = { createAiRouter };
