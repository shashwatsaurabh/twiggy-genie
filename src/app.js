import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createAuth } from './auth.js';
import { createCommerce } from './commerce.js';
import { createGenie } from './agent/genie.js';
import { mountMcp } from './mcp.js';
import { runHeuristicIntent } from './agent/heuristic.js';
import { findTool } from './tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const NOT_FOUND_CODES = new Set(['RESTAURANT_NOT_FOUND', 'DISH_NOT_FOUND', 'ORDER_NOT_FOUND', 'NOT_FOUND', 'ITEM_NOT_IN_CART']);

function sendResult(res, result, okStatus = 200) {
  if (!result) return res.status(500).json({ ok: false, error: { code: 'EMPTY_RESULT', message: 'No result' } });
  if (result.ok === false) {
    const status = NOT_FOUND_CODES.has(result.error?.code) ? 404 : 400;
    return res.status(status).json(result);
  }
  return res.status(okStatus).json(result);
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function createApp({ db, config, sessions = new Map() }) {
  const commerce = createCommerce(db, config);
  const auth = createAuth(db, config);
  const genie = createGenie({ commerce, config, sessions });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'authorization,content-type');
    res.set('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  const requireAuth = auth.requireAuth;

  // ---------- meta ----------
  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      service: 'twiggy-genie',
      version: '1.0.0',
      uptime_seconds: Math.round(process.uptime()),
      ...commerce.stats(),
      llm: { configured: genie.configured, provider: config.llm.provider, model: config.llm.model },
    });
  });

  app.get('/api/agent/status', (req, res) => {
    res.json({
      ok: true,
      configured: genie.configured,
      provider: config.llm.provider,
      model: config.llm.model,
      mode: genie.configured ? 'llm' : config.scriptedFallback ? 'scripted' : 'off',
      scripted_fallback: Boolean(config.scriptedFallback),
      message: genie.configured
        ? `Genie is using ${config.llm.provider} (${config.llm.model}).`
        : config.scriptedFallback
          ? `${config.llm.reason || 'No LLM provider configured'}. Chat runs in scripted demo mode: a deterministic planner over the same MCP tools.`
          : config.llm.reason || 'No LLM provider configured.',
      tools: ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order'],
    });
  });

  app.get('/api/cities', (req, res) => res.json({ ok: true, cities: commerce.listCities() }));

  // ---------- auth ----------
  app.post('/api/auth/signup', wrap(async (req, res) => sendResult(res, await auth.signup(req.body), 201)));
  app.post('/api/auth/login', wrap(async (req, res) => sendResult(res, await auth.login(req.body))));

  // Contract used by the automated tests: fresh user, profile, bearer token.
  app.post('/api/eval/token', wrap(async (req, res) => {
    const { diet, allergens, city, budget, default_budget } = req.body || {};
    const created = await auth.createEvalUser({ diet, allergens, city, default_budget: budget ?? default_budget });
    res.status(201).json({ token: created.token, user: created.user, user_id: created.user.id });
  }));

  app.post('/api/demo/session', wrap(async (req, res) => {
    const created = await auth.createEvalUser(req.body || {});
    res.status(201).json({ ok: true, token: created.token, user: created.user });
  }));

  app.get('/api/me', requireAuth, (req, res) => res.json({ ok: true, user: auth.publicUser(req.user) }));
  app.patch('/api/me', requireAuth, (req, res) => sendResult(res, auth.updateProfile(req.user.id, req.body || {})));

  // ---------- catalogue ----------
  app.get('/api/restaurants', requireAuth, (req, res) => {
    const params = {
      city: req.query.city,
      q: req.query.q,
      cuisine: req.query.cuisine,
      min_rating: req.query.min_rating ? Number(req.query.min_rating) : undefined,
      max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
      max_eta_minutes: req.query.max_eta ? Number(req.query.max_eta) : undefined,
      sort: req.query.sort,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    };
    sendResult(res, commerce.searchRestaurants(req.user, params));
  });

  app.get('/api/restaurants/:id', requireAuth, (req, res) => {
    sendResult(res, commerce.getMenu(req.user, req.params.id, { include_blocked: req.query.include_blocked === 'true' }));
  });

  // ---------- cart ----------
  app.get('/api/cart', requireAuth, (req, res) => res.json({ ok: true, ...commerce.cartView(req.user) }));
  app.post('/api/cart/items', requireAuth, (req, res) => sendResult(res, commerce.addToCart(req.user, req.body || {})));
  app.patch('/api/cart/items', requireAuth, (req, res) => sendResult(res, commerce.updateCartItem(req.user, req.body || {})));
  app.delete('/api/cart/items/:dishId', requireAuth, (req, res) => sendResult(res, commerce.removeFromCart(req.user, { dish_id: req.params.dishId })));
  app.post('/api/cart/clear', requireAuth, (req, res) => res.json(commerce.clearCart(req.user)));

  // ---------- orders ----------
  app.post('/api/orders/preview', requireAuth, (req, res) => sendResult(res, commerce.previewOrder(req.user)));
  app.post('/api/orders', requireAuth, (req, res) => sendResult(res, commerce.placeOrder(req.user, req.body || {}), 201));
  app.get('/api/orders/latest', requireAuth, (req, res) => {
    const order = commerce.latestOrder(req.user);
    if (!order) return res.status(404).json({ ok: false, error: { code: 'ORDER_NOT_FOUND', message: 'No orders yet' } });
    res.json({ ok: true, order });
  });
  app.get('/api/orders/:id', requireAuth, (req, res) => sendResult(res, commerce.trackOrder(req.user, req.params.id)));
  app.post('/api/orders/:id/cancel', requireAuth, (req, res) =>
    sendResult(res, commerce.cancelOrder(req.user, { order_id: req.params.id, reason: req.body?.reason })),
  );

  // ---------- MCP ----------
  mountMcp(app, { commerce, auth, requireAuth });

  // ---------- chat (SSE) ----------
  app.post('/api/chat', requireAuth, wrap(async (req, res) => {
    const { message, session_id: sessionId } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ ok: false, error: { code: 'INVALID_INPUT', message: 'message is required' } });
    }
    const scripted = !genie.configured && config.scriptedFallback;
    if (!genie.configured && !scripted) {
      return res.status(503).json({
        ok: false,
        error: {
          code: 'LLM_NOT_CONFIGURED',
          message: config.llm.reason || 'No LLM provider configured',
          hint: 'Set GROQ_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY in .env and restart. The commerce API and /mcp work without it.',
        },
      });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('status', {
      session_id: sessionId || 'default',
      mode: scripted ? 'scripted' : 'llm',
      provider: scripted ? 'scripted' : config.llm.provider,
      model: scripted ? 'planner' : config.llm.model,
      reason: scripted ? config.llm.reason : null,
    });

    if (scripted) {
      // No key: answer with the deterministic planner over the same tools so the
      // deployed demo still works. Every event says mode=scripted.
      const callTool = async (name, args = {}) => {
        const tool = findTool(name);
        send('tool_call', { name, args });
        let result;
        try {
          result = tool ? await tool.handler(commerce, req.user, args) : { ok: false, error: { code: 'UNKNOWN_TOOL', message: name } };
        } catch (e) {
          result = { ok: false, error: { code: 'TOOL_ERROR', message: e.message } };
        }
        send('tool_result', {
          name,
          ok: result.ok !== false,
          code: result.error?.code || null,
          message: result.error?.message || null,
          summary: result.ok === false ? 'refused' : 'ok',
        });
        if (['add_to_cart', 'view_cart', 'preview_order', 'place_order', 'cancel_order'].includes(name)) {
          send('cart', commerce.cartView(req.user));
        }
        return result;
      };
      try {
        const out = await runHeuristicIntent({ callTool, user: req.user, text: message });
        send('token', { text: out.finalText });
        send('done', { tool_calls: out.trace.length, provider: 'scripted', model: 'planner', cost_usd: 0, mode: 'scripted' });
        send('end', { ok: true, mode: 'scripted' });
      } catch (e) {
        send('error', { code: 'AGENT_ERROR', message: e.message });
        send('end', { ok: false });
      }
      res.end();
      return;
    }

    const result = await genie.run({
      user: req.user,
      sessionId: sessionId || 'default',
      message,
      onEvent: send,
    });
    if (!result.ok) send('error', result.error);
    send('end', { ok: result.ok });
    res.end();
  }));

  // ---------- static UI ----------
  app.use(express.static(path.join(root, 'public')));
  app.get('/', (req, res) => res.sendFile(path.join(root, 'public', 'index.html')));

  app.use((req, res) => {
    if (req.path.startsWith('/api') || req.path === '/mcp') {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.path}` } });
    }
    res.status(404).send('Not found');
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[error]', err?.message);
    if (res.headersSent) return res.end();
    res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err?.message || 'Internal error' } });
  });

  return { app, commerce, auth, genie };
}
