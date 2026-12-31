require("dotenv").config({ path: require("node:path").join(__dirname, "../../../.env") });
const { loadEnv } = require("../config/env");
const { createPostgresDb } = require("./postgres");

async function main() {
  const env = loadEnv();
  if (!env.databaseUrl) {
    console.log("DATABASE_URL is empty — no migration needed for in-memory dev fallback.");
    return;
  }
  const db = createPostgresDb(env.databaseUrl);
  try {
    await db.migrate();
    console.log("PostgreSQL migration 001_init.sql applied successfully.");
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
