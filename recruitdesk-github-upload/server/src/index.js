const path = require("node:path");
require("dotenv").config({ path: path.join(__dirname, "../../.env") });

const { loadEnv } = require("./config/env");
const { createDb } = require("./db");
const { createApp } = require("./app");

async function start() {
  const env = loadEnv();
  const db = createDb(env);

  if (db.migrate) {
    await db.migrate();
  }

  const app = createApp({ env, db });
  const host = "0.0.0.0";
  const server = app.listen(env.port, host, () => {
    console.log(`RecruitDesk running on http://${host}:${env.port}`);
    console.log(
      `  DB: ${db.kind} | Dev Auth Bypass: ${!env.isProd && env.allowDevAuth} | Billing: ${
        env.billingDisabled ? "disabled (Trial Mode)" : "enabled"
      } | Gemini: ${
        env.geminiApiKey ? env.geminiPrimaryModel : "deterministic fallback"
      }${env.geminiFallbackModel ? ` -> ${env.geminiFallbackModel}` : ""}`
    );
  });

  const shutdown = async () => {
    server.close();
    await db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start().catch((err) => {
  console.error("Failed to start RecruitDesk:", err.message);
  process.exit(1);
});
