import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bootTestApp, newUser } from './helpers.js';

async function connect(base, token) {
  const client = new Client({ name: 'twiggy-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

const structured = (res) => res.structuredContent ?? JSON.parse(res.content.find((c) => c.type === 'text').text);

test('MCP: a real client sees the eight tools with typed schemas', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);
  const client = await connect(app.base, token);
  t.after(() => client.close());

  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((x) => x.name).sort(),
    ['add_to_cart', 'cancel_order', 'get_menu', 'place_order', 'preview_order', 'search_restaurants', 'track_order', 'view_cart'],
  );
  for (const tool of tools) {
    assert.ok(tool.description && tool.description.length > 20, `${tool.name} needs a description`);
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} needs an object input schema`);
    assert.ok(tool.outputSchema && tool.outputSchema.type === 'object', `${tool.name} needs an output schema`);
  }
  const place = tools.find((x) => x.name === 'place_order');
  assert.deepEqual(place.inputSchema.required, ['confirmation_id']);
  assert.equal(place.inputSchema.properties.confirmation_id.type, 'string');
});

test('MCP: tools are scoped to the bearer token', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const a = await newUser(app.request);
  const b = await newUser(app.request);
  const ca = await connect(app.base, a.token);
  const cb = await connect(app.base, b.token);
  t.after(async () => {
    await ca.close();
    await cb.close();
  });

  const menu = structured(await ca.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } }));
  assert.equal(menu.ok, true);
  const dish = menu.dishes[0];

  const added = structured(await ca.callTool({ name: 'add_to_cart', arguments: { items: [{ dish_id: dish.id, qty: 2 }] } }));
  assert.equal(added.ok, true);
  assert.equal(added.cart.item_count, 2);

  const cartB = structured(await cb.callTool({ name: 'view_cart', arguments: {} }));
  assert.equal(cartB.item_count, 0, 'another user must not see this cart');

  const ordersB = structured(await cb.callTool({ name: 'track_order', arguments: {} }));
  assert.equal(ordersB.ok, false);
  assert.equal(ordersB.error.code, 'ORDER_NOT_FOUND');
});

test('MCP: full order flow over the protocol', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
  const client = await connect(app.base, token);
  t.after(() => client.close());

  const search = structured(await client.callTool({ name: 'search_restaurants', arguments: { q: 'Dosa', limit: 5 } }));
  assert.equal(search.ok, true);
  assert.ok(search.restaurants.length > 0);
  assert.ok(search.restaurants.every((r) => r.city === 'Bengaluru'));

  const menu = structured(await client.callTool({ name: 'get_menu', arguments: { restaurant_id: search.restaurants[0].id, limit: 10 } }));
  const dish = menu.dishes[0];

  const add = structured(await client.callTool({ name: 'add_to_cart', arguments: { items: [{ dish_id: dish.id, qty: 1 }] } }));
  assert.equal(add.ok, true);

  const preview = structured(await client.callTool({ name: 'preview_order', arguments: {} }));
  assert.equal(preview.ok, true);
  assert.ok(preview.confirmation_id);

  const placed = structured(
    await client.callTool({ name: 'place_order', arguments: { confirmation_id: preview.confirmation_id } }),
  );
  assert.equal(placed.ok, true);
  assert.equal(placed.order.status, 'PLACED');
  assert.equal(placed.order.total, preview.total);

  const tracked = structured(await client.callTool({ name: 'track_order', arguments: { order_id: placed.order.id } }));
  assert.equal(tracked.order.id, placed.order.id);
});

test('MCP: place_order rejects a missing confirmation id at the schema boundary', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);
  const client = await connect(app.base, token);
  t.after(() => client.close());

  let rejected = false;
  try {
    const res = await client.callTool({ name: 'place_order', arguments: {} });
    const text = res.content?.map((c) => c.text).join(' ') || '';
    rejected = res.isError === true && /confirmation_id|validation/i.test(text);
  } catch (err) {
    rejected = /confirmation_id|validation/i.test(err.message);
  }
  assert.equal(rejected, true, 'place_order must refuse a call without a confirmation id');
});

test('MCP: allergen dish is refused over the protocol', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request, { diet: 'veg', allergens: ['gluten'] });
  const client = await connect(app.base, token);
  t.after(() => client.close());

  const res = structured(await client.callTool({ name: 'add_to_cart', arguments: { items: [{ dish_id: 'D0003', qty: 1 }] } }));
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'GUARDRAIL_BLOCKED');

  const cart = structured(await client.callTool({ name: 'view_cart', arguments: {} }));
  assert.equal(cart.item_count, 0, 'nothing may be added when the guardrail blocks');
});

test('MCP: an unauthenticated request is refused with 401', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);

  const res = await fetch(`${app.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(res.status, 401);

  const getRes = await fetch(`${app.base}/mcp`, { headers: { accept: 'text/event-stream' } });
  assert.equal(getRes.status, 405);
});
