const { createPostgresDb } = require("./postgres");
const { createMemoryDb } = require("./memory");

function createDb(env) {
  if (env.databaseUrl) {
    return createPostgresDb(env.databaseUrl);
  }
  return createMemoryDb();
}

module.exports = { createDb };
