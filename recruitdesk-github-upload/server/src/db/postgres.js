const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");

function createPostgresDb(databaseUrl) {
  const pool = new Pool({ connectionString: databaseUrl });

  async function withTx(fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    kind: "postgres",

    async migrate() {
      const sql = fs.readFileSync(path.join(__dirname, "migrations", "001_init.sql"), "utf8");
      await pool.query(sql);
    },

    async ensureUserOrg({ userId, email, orgId, orgName = "Personal Workspace", initialBalancePaise = 0 }) {
      return withTx(async (client) => {
        const existing = await client.query(
          `SELECT org_id, user_id, email, role FROM org_members
           WHERE user_id = $1 AND ($2::uuid IS NULL OR org_id = $2::uuid)
           LIMIT 1`,
          [userId, orgId || null]
        );
        if (existing.rows.length > 0) return existing.rows[0];

        const resolvedOrgId = orgId || crypto.randomUUID();
        await client.query(
          `INSERT INTO orgs (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
          [resolvedOrgId, orgName]
        );
        const inserted = await client.query(
          `INSERT INTO org_members (org_id, user_id, email, role)
           VALUES ($1, $2, $3, 'owner')
           ON CONFLICT (org_id, user_id) DO UPDATE SET email = EXCLUDED.email
           RETURNING org_id, user_id, email, role`,
          [resolvedOrgId, userId, email || "unknown@local"]
        );
        const wRes = await client.query(
          `INSERT INTO wallets (org_id, balance_paise, currency, status)
           VALUES ($1, $2, 'INR', 'active')
           ON CONFLICT (org_id) DO NOTHING
           RETURNING org_id, balance_paise`,
          [resolvedOrgId, initialBalancePaise]
        );
        if (wRes.rows.length > 0 && initialBalancePaise > 0) {
          await client.query(
            `INSERT INTO wallet_ledger (id, org_id, entry_type, delta_paise, balance_after_paise, ref_type, ref_id)
             VALUES ($1, $2, 'manual_adjustment', $3, $3, 'dev_seed', 'initial')`,
            [crypto.randomUUID(), resolvedOrgId, initialBalancePaise]
          );
        }
        return inserted.rows[0];
      });
    },

    async getMember(userId, orgId) {
      const res = await pool.query(
        `SELECT org_id, user_id, email, role FROM org_members
         WHERE user_id = $1 AND ($2::uuid IS NULL OR org_id = $2::uuid)
         LIMIT 1`,
        [userId, orgId || null]
      );
      return res.rows[0] || null;
    },

    async getWallet(orgId) {
      const res = await pool.query(
        `SELECT org_id, balance_paise::bigint AS balance_paise, currency, status, updated_at
         FROM wallets WHERE org_id = $1`,
        [orgId]
      );
      if (!res.rows[0]) return null;
      return { ...res.rows[0], balance_paise: Number(res.rows[0].balance_paise) };
    },

    async getWalletLedger(orgId, limit = 25) {
      const res = await pool.query(
        `SELECT id, org_id, entry_type, delta_paise::bigint AS delta_paise,
                balance_after_paise::bigint AS balance_after_paise, ref_type, ref_id, created_at
         FROM wallet_ledger
         WHERE org_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [orgId, limit]
      );
      return res.rows.map((r) => ({
        ...r,
        delta_paise: Number(r.delta_paise),
        balance_after_paise: Number(r.balance_after_paise),
      }));
    },

    async applyPaymentEvent({ eventId, providerPaymentId, eventType, orgId, packId, amountPaise, rawPayload }) {
      return withTx(async (client) => {
        // Lock wallet row first
        const walletRes = await client.query(
          `SELECT org_id, balance_paise::bigint AS balance_paise, currency, status, updated_at
           FROM wallets WHERE org_id = $1 FOR UPDATE`,
          [orgId]
        );
        if (walletRes.rows.length === 0) {
          const err = new Error(`Unknown org_id: ${orgId}`);
          err.code = "ORG_NOT_FOUND";
          throw err;
        }

        // Dual idempotency check
        const dupRes = await client.query(
          `SELECT * FROM payment_events
           WHERE event_id = $1
              OR ($2::text IS NOT NULL AND provider_payment_id = $2::text AND event_type = $3::text)
           LIMIT 1`,
          [eventId, providerPaymentId || null, eventType]
        );
        if (dupRes.rows.length > 0) {
          return {
            duplicate: true,
            event: dupRes.rows[0],
            wallet: { ...walletRes.rows[0], balance_paise: Number(walletRes.rows[0].balance_paise) },
          };
        }

        const currentBalance = Number(walletRes.rows[0].balance_paise);
        let delta = 0;
        let entryType = null;
        let status = "ignored";

        if (eventType === "payment.succeeded") {
          delta = Math.abs(amountPaise);
          entryType = "topup";
          status = "processed";
        } else if (eventType === "refund.succeeded") {
          delta = -Math.abs(amountPaise);
          entryType = "refund";
          status = "processed";
        }

        let nextBalance = currentBalance;
        let nextStatus = walletRes.rows[0].status;

        if (status === "processed") {
          if (currentBalance + delta < 0) {
            nextBalance = 0;
            nextStatus = "frozen";
          } else {
            nextBalance = currentBalance + delta;
          }
          await client.query(
            `UPDATE wallets SET balance_paise = $2, status = $3, updated_at = now() WHERE org_id = $1`,
            [orgId, nextBalance, nextStatus]
          );
          await client.query(
            `INSERT INTO wallet_ledger (id, org_id, entry_type, delta_paise, balance_after_paise, ref_type, ref_id)
             VALUES ($1, $2, $3, $4, $5, 'payment_event', $6)`,
            [crypto.randomUUID(), orgId, entryType, delta, nextBalance, eventId]
          );
        }

        const eventInsert = await client.query(
          `INSERT INTO payment_events
             (id, event_id, provider_payment_id, event_type, org_id, pack_id, amount_paise, status, raw_payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
           RETURNING *`,
          [
            crypto.randomUUID(),
            eventId,
            providerPaymentId || null,
            eventType,
            orgId,
            packId || null,
            amountPaise,
            status,
            JSON.stringify(rawPayload),
          ]
        );

        return {
          duplicate: false,
          event: eventInsert.rows[0],
          wallet: {
            org_id: orgId,
            balance_paise: nextBalance,
            currency: walletRes.rows[0].currency,
            status: nextStatus,
            updated_at: new Date().toISOString(),
          },
        };
      });
    },

    async findCachedRun({ orgId, resumeHash, jdHash, pipelineVersion }) {
      const res = await pool.query(
        `SELECT * FROM resume_runs
         WHERE org_id = $1 AND resume_hash = $2 AND jd_hash = $3 AND pipeline_version = $4
         ORDER BY created_at DESC LIMIT 1`,
        [orgId, resumeHash, jdHash, pipelineVersion]
      );
      return res.rows[0] || null;
    },

    async saveResumeRun(run) {
      const runId = run.run_id || crypto.randomUUID();
      const res = await pool.query(
        `INSERT INTO resume_runs
           (run_id, org_id, user_id, resume_hash, jd_hash, pipeline_version,
            index_json, jd_demands_json, gaps_json, patches_json, token_usage)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb)
         RETURNING *`,
        [
          runId,
          run.org_id,
          run.user_id,
          run.resume_hash || "",
          run.jd_hash || "",
          run.pipeline_version || "v1",
          JSON.stringify(run.index_json || []),
          JSON.stringify(run.jd_demands_json || {}),
          JSON.stringify(run.gaps_json || []),
          JSON.stringify(run.patches_json || []),
          JSON.stringify(run.token_usage || { steps: [] }),
        ]
      );
      return res.rows[0];
    },

    async getResumeRun(runId, orgId) {
      const res = await pool.query(
        `SELECT * FROM resume_runs WHERE run_id = $1 AND org_id = $2`,
        [runId, orgId]
      );
      return res.rows[0] || null;
    },

    async updateResumeRun(runId, orgId, patch) {
      const current = await this.getResumeRun(runId, orgId);
      if (!current) return null;
      const res = await pool.query(
        `UPDATE resume_runs
         SET resume_hash = $3,
             jd_hash = $4,
             index_json = $5::jsonb,
             jd_demands_json = $6::jsonb,
             gaps_json = $7::jsonb,
             patches_json = $8::jsonb,
             token_usage = $9::jsonb
         WHERE run_id = $1 AND org_id = $2
         RETURNING *`,
        [
          runId,
          orgId,
          patch.resume_hash ?? current.resume_hash,
          patch.jd_hash ?? current.jd_hash,
          JSON.stringify(patch.index_json ?? current.index_json),
          JSON.stringify(patch.jd_demands_json ?? current.jd_demands_json),
          JSON.stringify(patch.gaps_json ?? current.gaps_json),
          JSON.stringify(patch.patches_json ?? current.patches_json),
          JSON.stringify(patch.token_usage ?? current.token_usage),
        ]
      );
      return res.rows[0] || null;
    },

    async commitExport({
      exportId,
      orgId,
      userId,
      runId,
      format,
      costPaise,
      contentSha256,
      artifactContentType,
      artifactFilename,
      artifactBytes,
    }) {
      return withTx(async (client) => {
        // Lock wallet row for atomic serialization
        const walletRes = await client.query(
          `SELECT org_id, balance_paise::bigint AS balance_paise, currency, status, updated_at
           FROM wallets WHERE org_id = $1 FOR UPDATE`,
          [orgId]
        );
        const wallet = walletRes.rows[0]
          ? { ...walletRes.rows[0], balance_paise: Number(walletRes.rows[0].balance_paise) }
          : null;

        const existingRes = await client.query(
          `SELECT * FROM export_ledger WHERE export_id = $1`,
          [exportId]
        );
        if (existingRes.rows.length > 0) {
          const existing = existingRes.rows[0];
          if (existing.org_id !== orgId) return { status: "forbidden" };
          return { status: "replay", exportRow: existing, wallet };
        }

        if (!wallet || wallet.status !== "active") {
          return { status: "frozen", wallet };
        }
        if (wallet.balance_paise < costPaise) {
          // Do NOT insert into export_ledger on 402 so top-up + retry with same export_id succeeds.
          return { status: "insufficient_funds", wallet };
        }

        const nextBalance = wallet.balance_paise - costPaise;
        await client.query(
          `UPDATE wallets SET balance_paise = $2, updated_at = now() WHERE org_id = $1`,
          [orgId, nextBalance]
        );

        const exportRes = await client.query(
          `INSERT INTO export_ledger
             (export_id, org_id, user_id, run_id, format, cost_paise, status,
              content_sha256, artifact_content_type, artifact_filename, artifact_bytes)
           VALUES ($1, $2, $3, $4, $5, $6, 'committed', $7, $8, $9, $10)
           RETURNING *`,
          [
            exportId,
            orgId,
            userId,
            runId || null,
            format,
            costPaise,
            contentSha256,
            artifactContentType,
            artifactFilename,
            artifactBytes,
          ]
        );

        await client.query(
          `INSERT INTO wallet_ledger (id, org_id, entry_type, delta_paise, balance_after_paise, ref_type, ref_id)
           VALUES ($1, $2, 'export_debit', $3, $4, 'export_ledger', $5)`,
          [crypto.randomUUID(), orgId, -costPaise, nextBalance, exportId]
        );

        return {
          status: "committed",
          exportRow: exportRes.rows[0],
          wallet: { ...wallet, balance_paise: nextBalance, updated_at: new Date().toISOString() },
        };
      });
    },

    async getExport(exportId, orgId) {
      const res = orgId
        ? await pool.query(`SELECT * FROM export_ledger WHERE export_id = $1 AND org_id = $2`, [exportId, orgId])
        : await pool.query(`SELECT * FROM export_ledger WHERE export_id = $1`, [exportId]);
      return res.rows[0] || null;
    },

    async close() {
      await pool.end();
    },
  };
}

module.exports = { createPostgresDb };
