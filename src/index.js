import { loadConfig } from './config.js';
import { openDb, seed } from './db.js';
import { createApp } from './app.js';
import { ensureDemoUsers } from './demoUsers.js';

const config = loadConfig();
const db = openDb(config.dbPath);
const seeded = seed(db, config.dataDir);
const { app, commerce } = createApp({ db, config });
const demoCreated = await ensureDemoUsers(db, config);

// Order-status simulator: one tick advances every order whose next status is due.
const sim = setInterval(() => {
  try {
    commerce.advanceOrders();
  } catch (e) {
    console.error('[simulator]', e.message);
  }
}, config.simTickMs);

const server = app.listen(config.port, () => {
  const stats = commerce.stats();
  console.log(`Twiggy Genie on http://localhost:${config.port}`);
  console.log(`  seed: ${seeded.seeded ? 'fresh' : 'existing'} - ${stats.restaurants} restaurants, ${stats.dishes} dishes, ${stats.users} users`);
  console.log(`  MCP:  POST /mcp (bearer token)`);
  console.log(`  LLM:  ${config.llm.provider ? `${config.llm.provider} / ${config.llm.model}` : `not configured - ${config.llm.reason}`}`);
  console.log(`  demo logins: ${demoCreated.length ? demoCreated.join(', ') : 'already present'} (password twiggy123)`);
});

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down`);
  clearInterval(sim);
  server.close(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
