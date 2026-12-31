const crypto = require("node:crypto");

class AsyncMutex {
  constructor() {
    this._tail = Promise.resolve();
  }
  run(fn) {
    const next = this._tail.then(fn, fn);
    this._tail = next.then(() => undefined, () => undefined);
    return next;
  }
}

function clone(val) {
  if (val === null || val === undefined) return val;
  if (Buffer.isBuffer(val)) return Buffer.from(val);
  return JSON.parse(JSON.stringify(val));
}

function createMemoryDb() {
  const mutex = new AsyncMutex();
  const state = {
    orgs: new Map(),
    orgMembers: new Map(), // `${org_id}:${user_id}` -> row
    wallets: new Map(),
    walletLedger: [],
    paymentEvents: [],
    resumeRuns: new Map(),
    exportLedger: new Map(),
  };

  return {
    kind: "memory",

    async ensureUserOrg({ userId, email, orgId, orgName = "Personal Workspace", initialBalancePaise = 0 }) {
      return mutex.run(async () => {
        for (const m of state.orgMembers.values()) {
          if (m.user_id === userId && (!orgId || m.org_id === orgId)) {
            return { org_id: m.org_id, user_id: m.user_id, email: m.email, role: m.role };
          }
        }
        const resolvedOrgId = orgId || crypto.randomUUID();
        if (!state.orgs.has(resolvedOrgId)) {
          state.orgs.set(resolvedOrgId, {
            id: resolvedOrgId,
            name: orgName,
            created_at: new Date().toISOString(),
          });
        }
        const member = {
          org_id: resolvedOrgId,
          user_id: userId,
          email: email || "unknown@local",
          role: "owner",
          created_at: new Date().toISOString(),
        };
        state.orgMembers.set(`${resolvedOrgId}:${userId}`, member);
        if (!state.wallets.has(resolvedOrgId)) {
          state.wallets.set(resolvedOrgId, {
            org_id: resolvedOrgId,
            balance_paise: initialBalancePaise,
            currency: "INR",
            status: "active",
            updated_at: new Date().toISOString(),
          });
          if (initialBalancePaise > 0) {
            state.walletLedger.unshift({
              id: crypto.randomUUID(),
              org_id: resolvedOrgId,
              entry_type: "manual_adjustment",
              delta_paise: initialBalancePaise,
              balance_after_paise: initialBalancePaise,
              ref_type: "dev_seed",
              ref_id: "initial",
              created_at: new Date().toISOString(),
            });
          }
        }
        return { ...member };
      });
    },

    async getMember(userId, orgId) {
      for (const m of state.orgMembers.values()) {
        if (m.user_id === userId && (!orgId || m.org_id === orgId)) {
          return { ...m };
        }
      }
      return null;
    },

    async getWallet(orgId) {
      const w = state.wallets.get(orgId);
      return w ? clone(w) : null;
    },

    async getWalletLedger(orgId, limit = 25) {
      return state.walletLedger
        .filter((e) => e.org_id === orgId)
        .slice(0, limit)
        .map(clone);
    },

    async applyPaymentEvent({ eventId, providerPaymentId, eventType, orgId, packId, amountPaise, rawPayload }) {
      return mutex.run(async () => {
        if (!state.orgs.has(orgId) || !state.wallets.has(orgId)) {
          const err = new Error(`Unknown org_id: ${orgId}`);
          err.code = "ORG_NOT_FOUND";
          throw err;
        }
        // Dual idempotency check
        const dupEvent = state.paymentEvents.find((e) => e.event_id === eventId);
        if (dupEvent) return { duplicate: true, event: clone(dupEvent), wallet: clone(state.wallets.get(orgId)) };
        if (providerPaymentId) {
          const dupPayment = state.paymentEvents.find(
            (e) => e.provider_payment_id === providerPaymentId && e.event_type === eventType
          );
          if (dupPayment) {
            return { duplicate: true, event: clone(dupPayment), wallet: clone(state.wallets.get(orgId)) };
          }
        }

        const wallet = state.wallets.get(orgId);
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

        if (status === "processed") {
          const nextBalance = wallet.balance_paise + delta;
          if (nextBalance < 0) {
            // Freeze wallet on refund exceeding remaining credits; clamp balance to 0
            wallet.balance_paise = 0;
            wallet.status = "frozen";
          } else {
            wallet.balance_paise = nextBalance;
          }
          wallet.updated_at = new Date().toISOString();

          state.walletLedger.unshift({
            id: crypto.randomUUID(),
            org_id: orgId,
            entry_type: entryType,
            delta_paise: delta,
            balance_after_paise: wallet.balance_paise,
            ref_type: "payment_event",
            ref_id: eventId,
            created_at: new Date().toISOString(),
          });
        }

        const eventRow = {
          id: crypto.randomUUID(),
          event_id: eventId,
          provider_payment_id: providerPaymentId || null,
          event_type: eventType,
          org_id: orgId,
          pack_id: packId || null,
          amount_paise: amountPaise,
          status,
          raw_payload: clone(rawPayload),
          processed_at: new Date().toISOString(),
        };
        state.paymentEvents.push(eventRow);

        return { duplicate: false, event: clone(eventRow), wallet: clone(wallet) };
      });
    },

    async findCachedRun({ orgId, resumeHash, jdHash, pipelineVersion }) {
      for (const r of state.resumeRuns.values()) {
        if (
          r.org_id === orgId &&
          r.resume_hash === resumeHash &&
          r.jd_hash === jdHash &&
          r.pipeline_version === pipelineVersion
        ) {
          return clone(r);
        }
      }
      return null;
    },

    async saveResumeRun(run) {
      return mutex.run(async () => {
        const record = {
          run_id: run.run_id || crypto.randomUUID(),
          org_id: run.org_id,
          user_id: run.user_id,
          resume_hash: run.resume_hash || "",
          jd_hash: run.jd_hash || "",
          pipeline_version: run.pipeline_version || "v1",
          index_json: clone(run.index_json || []),
          jd_demands_json: clone(run.jd_demands_json || {}),
          gaps_json: clone(run.gaps_json || []),
          patches_json: clone(run.patches_json || []),
          token_usage: clone(run.token_usage || { steps: [] }),
          created_at: new Date().toISOString(),
        };
        state.resumeRuns.set(record.run_id, record);
        return clone(record);
      });
    },

    async getResumeRun(runId, orgId) {
      const r = state.resumeRuns.get(runId);
      if (!r || r.org_id !== orgId) return null;
      return clone(r);
    },

    async updateResumeRun(runId, orgId, patch) {
      return mutex.run(async () => {
        const r = state.resumeRuns.get(runId);
        if (!r || r.org_id !== orgId) return null;
        if (patch.resume_hash !== undefined) r.resume_hash = patch.resume_hash;
        if (patch.jd_hash !== undefined) r.jd_hash = patch.jd_hash;
        if (patch.index_json !== undefined) r.index_json = clone(patch.index_json);
        if (patch.jd_demands_json !== undefined) r.jd_demands_json = clone(patch.jd_demands_json);
        if (patch.gaps_json !== undefined) r.gaps_json = clone(patch.gaps_json);
        if (patch.patches_json !== undefined) r.patches_json = clone(patch.patches_json);
        if (patch.token_usage !== undefined) r.token_usage = clone(patch.token_usage);
        return clone(r);
      });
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
      return mutex.run(async () => {
        const existing = state.exportLedger.get(exportId);
        if (existing) {
          if (existing.org_id !== orgId) {
            return { status: "forbidden" };
          }
          const wallet = state.wallets.get(orgId);
          return {
            status: "replay",
            exportRow: clone(existing),
            wallet: clone(wallet),
          };
        }

        const wallet = state.wallets.get(orgId);
        if (!wallet || wallet.status !== "active") {
          return { status: "frozen", wallet: wallet ? clone(wallet) : null };
        }
        if (wallet.balance_paise < costPaise) {
          // Crucial: DO NOT write to export_ledger on 402 so top-up + retry with same export_id works.
          return { status: "insufficient_funds", wallet: clone(wallet) };
        }

        wallet.balance_paise -= costPaise;
        wallet.updated_at = new Date().toISOString();

        const exportRow = {
          export_id: exportId,
          org_id: orgId,
          user_id: userId,
          run_id: runId || null,
          format,
          cost_paise: costPaise,
          status: "committed",
          content_sha256: contentSha256,
          artifact_content_type: artifactContentType,
          artifact_filename: artifactFilename,
          artifact_bytes: Buffer.from(artifactBytes),
          created_at: new Date().toISOString(),
        };
        state.exportLedger.set(exportId, exportRow);

        state.walletLedger.unshift({
          id: crypto.randomUUID(),
          org_id: orgId,
          entry_type: "export_debit",
          delta_paise: -costPaise,
          balance_after_paise: wallet.balance_paise,
          ref_type: "export_ledger",
          ref_id: exportId,
          created_at: new Date().toISOString(),
        });

        return {
          status: "committed",
          exportRow: clone(exportRow),
          wallet: clone(wallet),
        };
      });
    },

    async getExport(exportId, orgId) {
      const row = state.exportLedger.get(exportId);
      if (!row || (orgId && row.org_id !== orgId)) return null;
      return clone(row);
    },

    async close() {
      // No-op for in-memory adapter
    },
  };
}

module.exports = { createMemoryDb };
