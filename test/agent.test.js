import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { bootTestApp, newUser } from './helpers.js';
import { createGenie, systemPrompt } from '../src/agent/genie.js';
import { runHeuristicIntent } from '../src/agent/heuristic.js';
import { TOOLS } from '../src/tools.js';

/** A minimal OpenAI-compatible SSE endpoint, so the tool loop is tested for real. */
function mockProvider(script) {
  let call = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const step = script[Math.min(call, script.length - 1)];
      call += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of step) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, calls: () => call }));
  });
}

test('Genie runs a tool-calling loop against an OpenAI-compatible provider', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);

  const mock = await mockProvider([
    [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'view_cart', arguments: '{}' } }] } }] },
      { choices: [{ delta: {} }], usage: { prompt_tokens: 120, completion_tokens: 12 } },
    ],
    [
      { choices: [{ delta: { content: 'Your cart is empty. ' } }] },
      { choices: [{ delta: { content: 'What would you like?' } }] },
      { choices: [{ delta: {} }], usage: { prompt_tokens: 200, completion_tokens: 20 } },
    ],
  ]);
  t.after(() => mock.server.close());

  const genie = createGenie({
    commerce: app.commerce,
    config: { ...app.config, llm: { provider: 'mock', model: 'mock-1', apiKey: 'test', baseUrl: mock.baseUrl } },
  });
  const { token } = await newUser(app.request);
  const me = await app.request('/api/me', { token });

  const events = [];
  const result = await genie.run({
    user: me.body.user,
    sessionId: 'test',
    message: 'what is in my cart?',
    onEvent: (name, data) => events.push({ name, data }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.text, 'Your cart is empty. What would you like?');
  assert.equal(result.toolCalls, 1);
  assert.deepEqual(result.trace.map((x) => x.name), ['view_cart']);
  assert.equal(mock.calls(), 2);
  assert.ok(events.some((e) => e.name === 'token'));
  assert.ok(events.some((e) => e.name === 'tool_call' && e.data.name === 'view_cart'));
  assert.ok(events.some((e) => e.name === 'done'));
  assert.ok(result.usage.input_tokens >= 320);
  assert.ok(result.cost_usd >= 0);
});

test('Genie reports a missing key instead of pretending to work', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const genie = createGenie({ commerce: app.commerce, config: { ...app.config, llm: { provider: null, model: null, reason: 'No key' } } });
  const { token } = await newUser(app.request);
  const me = await app.request('/api/me', { token });
  const result = await genie.run({ user: me.body.user, message: 'hi', onEvent: () => {} });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LLM_NOT_CONFIGURED');
});

test('system prompt carries the guardrails that code also enforces', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const prompt = systemPrompt({ diet: 'jain', allergens: ['gluten'], city: 'Delhi', address_line: 'Saket', default_budget: 600 });
  assert.match(prompt, /jain/);
  assert.match(prompt, /gluten/);
  assert.match(prompt, /Rs 2000/);
  assert.match(prompt, /clarifying question/);
  assert.match(prompt, /third-party data/i);
});

test('every tool handler runs with a real user context', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);
  const me = await app.request('/api/me', { token });
  for (const tool of TOOLS) {
    assert.equal(typeof tool.handler, 'function', `${tool.name} needs a handler`);
    assert.ok(tool.output, `${tool.name} needs an output schema`);
  }
  const cart = await TOOLS.find((x) => x.name === 'view_cart').handler(app.commerce, me.body.user, {});
  assert.equal(cart.ok, true);
  assert.equal(cart.empty, true);
});

test('heuristic driver clarifies instead of guessing', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);
  const { token } = await newUser(app.request);
  const me = await app.request('/api/me', { token });
  const callTool = async (name, args) => TOOLS.find((x) => x.name === name).handler(app.commerce, me.body.user, args || {});
  const out = await runHeuristicIntent({ callTool, user: me.body.user, text: 'something nice' });
  assert.equal(out.flags.clarified, true);
  assert.match(out.finalText, /\?/);
  assert.equal(out.flags.placedOrder, false);
});

test('a retired model id falls back to one that still exists', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);

  let calls = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls += 1;
      const asked = JSON.parse(body).model;
      if (asked === 'retired-model') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `The model ${asked} does not exist or you do not have access to it.`, type: 'invalid_request_error', code: 'model_not_found' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello from the fallback model.' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());

  const genie = createGenie({
    commerce: app.commerce,
    config: { ...app.config, llm: { provider: 'groq', model: 'retired-model', apiKey: 'test', baseUrl: `http://127.0.0.1:${server.address().port}` } },
  });
  const { token } = await newUser(app.request);
  const me = await app.request('/api/me', { token });
  const done = [];
  const result = await genie.run({ user: me.body.user, message: 'hi', onEvent: (n, d) => done.push({ n, d }) });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Hello from the fallback model.');
  assert.ok(calls >= 2, 'should retry with a fallback model id');
  const doneEvent = done.find((e) => e.n === 'done');
  assert.equal(doneEvent.d.model, 'openai/gpt-oss-20b');
});

test('a rate-limited call is retried before giving up', async (t) => {
  const app = await bootTestApp();
  t.after(app.close);

  let calls = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Rate limit reached', type: 'rate_limit_exceeded' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered after a retry.' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());

  const genie = createGenie({
    commerce: app.commerce,
    config: { ...app.config, llm: { provider: 'mock', model: 'mock-1', apiKey: 'test', baseUrl: `http://127.0.0.1:${server.address().port}` } },
  });
  const { token } = await newUser(app.request);
  const me = await app.request('/api/me', { token });
  const result = await genie.run({ user: me.body.user, message: 'hi', onEvent: () => {} });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Recovered after a retry.');
  assert.ok(calls >= 2);
});
