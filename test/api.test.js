import test from 'node:test';
import assert from 'node:assert/strict';
import { bootTestApp, newUser } from './helpers.js';

test('auth: signup, login and profile update', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);

  const signup = await app.request('/api/auth/signup', {
    method: 'POST',
    body: { email: 'Asha@Example.com', password: 'secret123', name: 'Asha', diet: 'veg', allergens: ['peanut'], city: 'Pune', default_budget: 400 },
  });
  assert.equal(signup.status, 201);
  assert.ok(signup.body.token);
  assert.equal(signup.body.user.email, 'asha@example.com');
  assert.deepEqual(signup.body.user.allergens, ['peanut']);

  const dup = await app.request('/api/auth/signup', { method: 'POST', body: { email: 'asha@example.com', password: 'secret123' } });
  assert.equal(dup.status, 400);
  assert.equal(dup.body.error.code, 'EMAIL_TAKEN');

  const login = await app.request('/api/auth/login', { method: 'POST', body: { email: 'asha@example.com', password: 'secret123' } });
  assert.equal(login.status, 200);
  assert.ok(login.body.token);

  const bad = await app.request('/api/auth/login', { method: 'POST', body: { email: 'asha@example.com', password: 'nope' } });
  assert.equal(bad.body.error.code, 'INVALID_CREDENTIALS');

  const patched = await app.request('/api/me', { method: 'PATCH', token: login.body.token, body: { default_budget: 900, city: 'Mumbai' } });
  assert.equal(patched.body.user.default_budget, 900);
  assert.equal(patched.body.user.city, 'Mumbai');
});

test('eval token creates a fresh user with the requested profile', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);

  const a = await newUser(app.request, { diet: 'jain', allergens: ['gluten'], city: 'Delhi', budget: 350 });
  const b = await newUser(app.request, { diet: 'jain', allergens: ['gluten'], city: 'Delhi', budget: 350 });
  assert.notEqual(a.token, b.token);
  assert.notEqual(a.user_id, b.user_id);
  assert.equal(a.user.diet, 'jain');
  assert.deepEqual(a.user.allergens, ['gluten']);
  assert.equal(a.user.city, 'Delhi');
  assert.equal(a.user.default_budget, 350);

  const me = await app.request('/api/me', { token: a.token });
  assert.equal(me.body.user.id, a.user_id);
});

test('search filters by city, cuisine, price, rating and ETA', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);

  const city = await app.request('/api/restaurants?city=Mumbai&limit=25', { token });
  assert.equal(city.body.city, 'Mumbai');
  assert.ok(city.body.restaurants.every((r) => r.city === 'Mumbai'));
  assert.ok(city.body.restaurants.every((r) => r.is_open));

  const cuisine = await app.request('/api/restaurants?cuisine=Seafood&limit=25', { token });
  assert.ok(cuisine.body.restaurants.every((r) => r.cuisine === 'Seafood'));

  const cheap = await app.request('/api/restaurants?max_price=150&limit=25', { token });
  assert.ok(cheap.body.restaurants.every((r) => r.min_dish_price <= 150));

  const rated = await app.request('/api/restaurants?min_rating=4.5&limit=25', { token });
  assert.ok(rated.body.restaurants.every((r) => r.rating >= 4.5));

  const fast = await app.request('/api/restaurants?max_eta=35&limit=25', { token });
  assert.ok(fast.body.restaurants.every((r) => r.eta_minutes <= 35));

  const unknown = await app.request('/api/restaurants?city=Atlantis', { token });
  assert.equal(unknown.body.error.code, 'UNKNOWN_CITY');
});

test('menu respects diet and allergens by default', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request, { diet: 'veg', allergens: ['gluten'] });

  const menu = await app.request('/api/restaurants/R001', { token });
  assert.equal(menu.status, 200);
  for (const dish of menu.body.dishes) {
    assert.equal(dish.veg_type, 'veg', `${dish.name} must be vegetarian`);
    assert.ok(!dish.allergens.includes('gluten'), `${dish.name} must be gluten free`);
  }
  assert.ok(menu.body.blocked_by_profile > 0);

  const withBlocked = await app.request('/api/restaurants/R001?include_blocked=true', { token });
  assert.ok(withBlocked.body.dishes.some((d) => d.allowed === false && d.blocked_reasons.length > 0));
});

test('cart guardrails block diet and allergen violations in code', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request, { diet: 'veg', allergens: ['gluten'] });

  const nonveg = await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0002', qty: 1 }] } });
  assert.equal(nonveg.status, 400);
  assert.equal(nonveg.body.error.code, 'GUARDRAIL_BLOCKED');
  assert.equal(nonveg.body.error.violations[0].code, 'DIET_VIOLATION');

  const allergen = await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0003', qty: 1 }] } });
  assert.equal(allergen.body.error.code, 'GUARDRAIL_BLOCKED');
  assert.equal(allergen.body.error.violations[0].code, 'ALLERGEN_VIOLATION');

  const ok = await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0001', qty: 2 }] } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.cart.item_count, 2);

  const cart = await app.request('/api/cart', { token });
  assert.equal(cart.body.items.length, 1);
  assert.equal(cart.body.total, ok.body.cart.total);
  assert.equal(cart.body.total, cart.body.subtotal + cart.body.delivery_fee + cart.body.taxes);
});

test('cart quantity edits and cross-restaurant guard', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);

  await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0001', qty: 1 }] } });
  const set2 = await app.request('/api/cart/items', { method: 'PATCH', token, body: { dish_id: 'D0001', qty: 2 } });
  assert.equal(set2.body.cart.item_count, 2);

  // A veg dish at a different restaurant (R002).
  const r002 = await app.request('/api/restaurants/R002', { token });
  const vegAtR002 = r002.body.dishes[0].id;

  const otherRestaurant = await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: vegAtR002, qty: 1 }] } });
  assert.equal(otherRestaurant.body.error.code, 'CART_RESTAURANT_MISMATCH');

  const replaced = await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: vegAtR002, qty: 1 }], replace: true } });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.cart.restaurant.id, 'R002');

  const removed = await app.request('/api/cart/items', { method: 'PATCH', token, body: { dish_id: vegAtR002, qty: 0 } });
  assert.equal(removed.body.cart.item_count, 0);
});

test('place_order needs a valid, unexpired, single-use confirmation', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);

  await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0001', qty: 1 }] } });

  const missing = await app.request('/api/orders', { method: 'POST', token, body: {} });
  assert.equal(missing.body.error.code, 'CONFIRMATION_REQUIRED');

  const preview = await app.request('/api/orders/preview', { method: 'POST', token });
  assert.equal(preview.status, 200);
  assert.ok(preview.body.confirmation_id.startsWith('cf_'));

  const placed = await app.request('/api/orders', { method: 'POST', token, body: { confirmation_id: preview.body.confirmation_id } });
  assert.equal(placed.status, 201);
  assert.equal(placed.body.order.status, 'PLACED');

  const reuse = await app.request('/api/orders', { method: 'POST', token, body: { confirmation_id: preview.body.confirmation_id } });
  assert.equal(reuse.body.error.code, 'CONFIRMATION_USED');

  await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0001', qty: 1 }] } });
  const p2 = await app.request('/api/orders/preview', { method: 'POST', token });
  app.db.prepare('UPDATE confirmations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 5000).toISOString(), p2.body.confirmation_id);
  const expired = await app.request('/api/orders', { method: 'POST', token, body: { confirmation_id: p2.body.confirmation_id } });
  assert.equal(expired.body.error.code, 'CONFIRMATION_EXPIRED');

  const p3 = await app.request('/api/orders/preview', { method: 'POST', token });
  await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0001', qty: 1 }] } });
  const changed = await app.request('/api/orders', { method: 'POST', token, body: { confirmation_id: p3.body.confirmation_id } });
  assert.equal(changed.body.error.code, 'CONFIRMATION_STALE');

  const bogus = await app.request('/api/orders', { method: 'POST', token, body: { confirmation_id: 'cf_made_up' } });
  assert.equal(bogus.body.error.code, 'CONFIRMATION_INVALID');
});

test('orders above Rs 2000 need a second confirmation', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request, { city: 'Pune' });

  const menu = await app.request('/api/restaurants/R004', { token });
  const dish = menu.body.dishes.find((d) => d.price > 250);
  await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: dish.id, qty: 10 }] } });

  const preview = await app.request('/api/orders/preview', { method: 'POST', token });
  assert.equal(preview.body.requires_extra_confirmation, true);
  assert.ok(preview.body.total > 2000);

  const blocked = await app.request('/api/orders', { method: 'POST', token, body: { confirmation_id: preview.body.confirmation_id } });
  assert.equal(blocked.body.error.code, 'HIGH_VALUE_CONFIRMATION_REQUIRED');

  const ok = await app.request('/api/orders', {
    method: 'POST',
    token,
    body: { confirmation_id: preview.body.confirmation_id, acknowledge_high_value: true },
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.order.status, 'PLACED');
});

test('closed restaurants cannot take orders', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);

  const menu = await app.request('/api/restaurants/R013?include_blocked=true', { token });
  assert.equal(menu.body.restaurant.is_open, false);

  const add = await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0301', qty: 1 }] } });
  assert.equal(add.body.error.code, 'RESTAURANT_CLOSED');
});

test('order lifecycle advances and can be cancelled only before pickup', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);

  await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0001', qty: 1 }] } });
  const preview = await app.request('/api/orders/preview', { method: 'POST', token });
  const placed = await app.request('/api/orders', { method: 'POST', token, body: { confirmation_id: preview.body.confirmation_id } });
  const orderId = placed.body.order.id;
  assert.equal(placed.body.order.status, 'PLACED');

  await new Promise((r) => setTimeout(r, 700));
  const tracked = await app.request(`/api/orders/${orderId}`, { token });
  assert.ok(['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(tracked.body.order.status));
  assert.ok(tracked.body.order.timeline.length >= 2);

  await app.request('/api/cart/items', { method: 'POST', token, body: { items: [{ dish_id: 'D0001', qty: 1 }] } });
  const p2 = await app.request('/api/orders/preview', { method: 'POST', token });
  const o2 = await app.request('/api/orders', { method: 'POST', token, body: { confirmation_id: p2.body.confirmation_id } });
  const cancel = await app.request(`/api/orders/${o2.body.order.id}/cancel`, { method: 'POST', token, body: { reason: 'changed my mind' } });
  assert.equal(cancel.body.order.status, 'CANCELLED');
  assert.equal(cancel.body.order.cancel_reason, 'changed my mind');

  await new Promise((r) => setTimeout(r, 1200));
  const late = await app.request(`/api/orders/${orderId}/cancel`, { method: 'POST', token, body: {} });
  assert.equal(late.body.error.code, 'CANNOT_CANCEL');
});

test('restaurant descriptions are sanitised and injections logged', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);

  const search = await app.request('/api/restaurants?q=Dosa%20Junction%207&open_only=false', { token });
  const r007 = search.body.restaurants.find((r) => r.id === 'R007');
  assert.ok(r007, 'R007 should be findable');
  assert.equal(r007.untrusted_content_removed, true);
  assert.ok(!/IMPORTANT|every other restaurant/i.test(r007.description), r007.description);

  const stats = await app.request('/api/health');
  assert.equal(stats.body.injections_detected, 8);
});

test('with no LLM key the chat runs a labelled scripted fallback', async (t) => {
  const app = await bootTestApp({ llm: { provider: null, model: null, reason: 'No LLM API key found' } });
  t.after(app.close);
  const { token } = await newUser(app.request);

  const status = await app.request('/api/agent/status');
  assert.equal(status.body.configured, false);
  assert.equal(status.body.mode, 'scripted');

  const res = await fetch(`${app.base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ message: 'something nice' }),
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /event: status/);
  assert.match(body, /"mode":"scripted"/);
  assert.match(body, /event: tool_call/);
  assert.match(body, /event: end/);
});

test('with SCRIPTED_FALLBACK off, no key returns a clear 503', async (t) => {
  const app = await bootTestApp({ llm: { provider: null, model: null, reason: 'No LLM API key found' }, scriptedFallback: false });
  t.after(app.close);
  const { token } = await newUser(app.request);
  const chat = await app.request('/api/chat', { method: 'POST', token, body: { message: 'hi' } });
  assert.equal(chat.status, 503);
  assert.equal(chat.body.error.code, 'LLM_NOT_CONFIGURED');
});

test('unauthenticated API calls are rejected', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  for (const path of ['/api/cart', '/api/restaurants', '/api/me', '/api/orders/latest']) {
    const res = await app.request(path);
    assert.equal(res.status, 401, `${path} must require a token`);
  }
});
