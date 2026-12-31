const path = require("node:path");
const express = require("express");
const cors = require("cors");
const { createAuthMiddleware } = require("./middleware/auth");
const { createOrgRateLimiter } = require("./middleware/rateLimit");
const { createGeminiClient } = require("./services/gemini");
const { createPipelineService } = require("./services/pipeline");
const { createLayoutStore } = require("./services/layoutStore");
const { createWalletRouter } = require("./routes/wallet");
const { createAiRouter } = require("./routes/ai");
const { createExportsRouter } = require("./routes/exports");

function isOriginAllowed(origin, rawPatterns) {
  if (!origin) return true; // curl, server-to-server, Render health checks
  const patterns = String(rawPatterns || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!patterns.length || patterns.includes("*")) return true;

  return patterns.some((pattern) => {
    if (pattern === origin) return true;
    if (pattern.includes("*")) {
      const escaped = pattern
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^./]+");
      return new RegExp(`^${escaped}$`, "i").test(origin);
    }
    return false;
  });
}

function createApp({ env, db, fetchImpl }) {
  const app = express();

  app.use(
    cors({
      origin(origin, callback) {
        if (isOriginAllowed(origin, env.corsOrigin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
      allowedHeaders: ["Authorization", "Content-Type", "X-Org-Id"],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    })
  );

  app.use(express.json({ limit: "2mb" }));

  // Public health check
  app.get("/api/health", (req, res) => {
    res.json({
      ok: true,
      db: db.kind,
      auth_dev_bypass: !env.isProd && env.allowDevAuth,
      billing_disabled: Boolean(env.billingDisabled),
      trial_mode: Boolean(env.trialMode),
      gemini_configured: Boolean(env.geminiApiKey),
      gemini_model_primary: env.geminiPrimaryModel,
      gemini_model_fallback: env.geminiFallbackModel || null,
    });
  });

  const requireAuth = createAuthMiddleware({ env, db });
  const aiRateLimiter = createOrgRateLimiter({ maxPerWindow: env.aiRateLimitPerMin });
  const gemini = createGeminiClient({ env, fetchImpl });
  const pipeline = createPipelineService({ db, gemini });
  const layoutStore = createLayoutStore();
  const exportsApi = createExportsRouter({ db, env, layoutStore });

  // Signed download route accepts HMAC token (without Bearer header)
  app.get("/api/exports/:exportId/download", exportsApi.downloadHandler());

  // Protected API routes
  app.use("/api/wallet", requireAuth, createWalletRouter({ db, env }));
  app.use("/api/ai", requireAuth, createAiRouter({ pipeline, rateLimiter: aiRateLimiter, layoutStore }));
  app.post("/api/exports/commit", requireAuth, exportsApi.commitHandler());

  // Static frontend
  const webDir = path.join(__dirname, "..", "..", "web");
  app.use(express.static(webDir));
  app.get("/", (req, res) => res.sendFile(path.join(webDir, "index.html")));

  // Error handler
  app.use((err, req, res, _next) => {
    const status = err.status || (err.code === "LIMIT_FILE_SIZE" ? 413 : 500);
    if (status >= 500 && env.nodeEnv !== "test") {
      console.error("[RecruitDesk Error]", err);
    }
    return res.status(status).json({
      error: status >= 500 && env.isProd ? "Internal server error." : err.message || "Request failed.",
      code: err.code || undefined,
    });
  });

  return app;
}

module.exports = { createApp };
