import { loadConfig } from '../src/config.js';
import { openDb, seed } from '../src/db.js';
import { createApp } from '../src/app.js';

/** Boot the whole app on an ephemeral port with a fresh in-memory database. */
export async function bootTestApp(overrides = {}) {
  const config = {
    ...loadConfig(),
    dbPath: ':memory:',
    confirmTtlMs: 60_000,
    simSteps: { ACCEPTED: 150, PREPARING: 150, OUT_FOR_DELIVERY: 150, DELIVERED: 150 },
    simTickMs: 100,
    ...overrides,
  };
  const db = openDb(':memory:');
  seed(db, config.dataDir);
  const ctx = createApp({ db, config });
  const server = ctx.app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const sim = setInterval(() => ctx.commerce.advanceOrders(), config.simTickMs);

  const request = async (path, { method = 'GET', body, token } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  const close = async () => {
    clearInterval(sim);
    server.close();
    db.close();
    await new Promise((r) => setTimeout(r, 30));
  };

  return { ...ctx, db, config, base, request, close };
}

export async function newUser(request, profile = {}) {
  const { body } = await request('/api/eval/token', {
    method: 'POST',
    body: { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500, ...profile },
  });
  return body;
}
