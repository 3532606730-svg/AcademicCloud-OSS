import { loadSqliteConfig } from "./config.js";
import { openSqliteDatabase } from "./database.js";
import { initializeDatabase } from "./initialize.js";

const config = loadSqliteConfig();
const database = openSqliteDatabase(config.databasePath);
try {
  const result = initializeDatabase(database, config);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  database.close();
}
