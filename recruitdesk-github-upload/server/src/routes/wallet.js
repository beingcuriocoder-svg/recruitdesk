const express = require("express");
const { listPacks, EXPORT_COSTS_PAISE } = require("../config/packs");

function createWalletRouter({ db, env }) {
  const router = express.Router();

  router.get("/", async (req, res, next) => {
    try {
      const wallet = await db.getWallet(req.auth.org_id);
      if (!wallet) {
        return res.status(404).json({ error: "Wallet not found." });
      }
      return res.json({
        org_id: wallet.org_id,
        user_id: req.auth.user_id,
        email: req.auth.email,
        role: req.auth.role,
        auth_mode: req.auth.mode,
        db_mode: db.kind,
        gemini_configured: Boolean(env.geminiApiKey),
        gemini_model_primary: env.geminiPrimaryModel,
        gemini_model_fallback: env.geminiFallbackModel || null,
        billing_disabled: Boolean(env.billingDisabled),
        trial_mode: Boolean(env.trialMode),
        balance_paise: wallet.balance_paise,
        currency: wallet.currency,
        status: wallet.status,
        updated_at: wallet.updated_at,
        packs: listPacks(),
        export_costs_paise: EXPORT_COSTS_PAISE,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/ledger", async (req, res, next) => {
    try {
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || "25", 10) || 25));
      const entries = await db.getWalletLedger(req.auth.org_id, limit);
      return res.json({ org_id: req.auth.org_id, entries });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createWalletRouter };
