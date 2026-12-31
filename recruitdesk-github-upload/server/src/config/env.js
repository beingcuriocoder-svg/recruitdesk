const crypto = require("node:crypto");

function loadEnv(overrides = {}) {
  const source = { ...process.env, ...overrides };
  const nodeEnv = source.NODE_ENV || "development";
  const allowDevAuth = source.ALLOW_DEV_AUTH === "true";
  const trialMode =
    source.TRIAL_MODE !== undefined
      ? source.TRIAL_MODE === "true"
      : nodeEnv !== "production";
  const billingDisabled =
    source.BILLING_DISABLED !== undefined
      ? source.BILLING_DISABLED === "true"
      : trialMode || nodeEnv !== "production";

  if (nodeEnv === "production" && allowDevAuth) {
    throw new Error(
      "FATAL: ALLOW_DEV_AUTH=true is strictly forbidden when NODE_ENV=production."
    );
  }

  const exportSigningSecret =
    source.EXPORT_SIGNING_SECRET ||
    (nodeEnv === "production"
      ? (() => {
          throw new Error("FATAL: EXPORT_SIGNING_SECRET is required in production.");
        })()
      : crypto.createHash("sha256").update("recruitdesk-dev-signing-secret").digest("hex"));

  return {
    nodeEnv,
    isProd: nodeEnv === "production",
    port: parseInt(source.PORT || "3000", 10),
    appBaseUrl: source.APP_BASE_URL || `http://localhost:${source.PORT || "3000"}`,
    corsOrigin: source.CORS_ORIGINS || source.CORS_ORIGIN || "https://*.web.app,https://*.firebaseapp.com,http://localhost:3000",
    exportSigningSecret,
    databaseUrl: (source.DATABASE_URL || "").trim(),
    supabaseUrl: (source.SUPABASE_URL || "").trim(),
    supabaseJwtSecret: (source.SUPABASE_JWT_SECRET || "").trim(),
    supabaseJwtAudience: (source.SUPABASE_JWT_AUDIENCE || "authenticated").trim(),
    allowDevAuth,
    devUserId: source.DEV_USER_ID || "00000000-0000-4000-8000-000000000001",
    devOrgId: source.DEV_ORG_ID || "00000000-0000-4000-8000-000000000010",
    devUserEmail: source.DEV_USER_EMAIL || "recruiter@demo.recruitdesk.local",
    geminiApiKey: (source.GEMINI_API_KEY || "").trim(),
    geminiPrimaryModel: (source.GEMINI_MODEL_PRIMARY || "gemini-3.5-flash-lite").trim(),
    geminiFallbackModel: (source.GEMINI_MODEL_FALLBACK || "").trim(),
    geminiMaxRetries: parseInt(source.GEMINI_MAX_RETRIES || "2", 10),
    trialMode,
    billingDisabled,
    aiRateLimitPerMin: parseInt(source.AI_RATE_LIMIT_PER_MIN || "30", 10),
    devInitialBalancePaise: parseInt(source.DEV_INITIAL_BALANCE_PAISE || "0", 10),
  };
}

module.exports = { loadEnv };
