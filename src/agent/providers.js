import { geminiTools, openAiTools } from '../tools.js';

/**
 * LLM providers. One internal message format (OpenAI-style) and two adapters:
 * OpenAI-compatible (Groq, OpenRouter, OpenAI, the local mock) and Gemini.
 * The provider is chosen by env var; see resolveLlm() in src/config.js.
 */

const DEFAULT_BASE = {
  groq: 'https://api.groq.com/openai/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  openai: 'https://api.openai.com/v1',
  mock: null,
};

// USD per 1M tokens. Estimates for cost reporting only.
const PRICES = {
  groq: { input: 0.59, output: 0.79 },
  gemini: { input: 0.1, output: 0.4 },
  openrouter: { input: 0.1, output: 0.4 },
  openai: { input: 0.15, output: 0.6 },
  mock: { input: 0, output: 0 },
};

export function estimateCostUsd(provider, usage = {}) {
  const p = PRICES[provider] || PRICES.mock;
  const i = Number(usage.input_tokens || 0);
  const o = Number(usage.output_tokens || 0);
  return (i / 1e6) * p.input + (o / 1e6) * p.output;
}

export class LlmError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.body = body;
  }
}

async function* sseChunks(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (chunk.trim()) yield chunk;
    }
  }
  if (buf.trim()) yield buf;
}

const parseJson = (s, fallback = {}) => {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
};

// If a provider retires a model id, the demo should degrade to a model that
// still exists instead of showing a 404 to the reviewer. Order matters: the
// configured model is always tried first.
const MODEL_FALLBACKS = {
  groq: ['openai/gpt-oss-20b', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b'],
  openai: ['gpt-4o-mini'],
  openrouter: ['google/gemini-2.0-flash-001', 'meta-llama/llama-3.3-70b-instruct'],
  gemini: ['gemini-2.0-flash', 'gemini-2.5-flash'],
  mock: [],
};

const isModelMissing = (status, body) =>
  (status === 404 || status === 400) && /model_not_found|does not exist|do not have access|decommissioned|not supported/i.test(body || '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRY_DELAYS = [4000, 9000];

async function openAiCompatChat({ llm, messages, tools, onText, temperature = 0.2 }) {
  const candidates = [llm.model, ...(MODEL_FALLBACKS[llm.provider] || []).filter((m) => m !== llm.model)];
  let lastError = null;
  for (const model of candidates) {
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt += 1) {
      try {
        return await openAiCompatOnce({ llm: { ...llm, model }, messages, tools, onText, temperature });
      } catch (e) {
        lastError = e;
        // Free tiers are rate limited per minute. Wait out a short window
        // instead of showing the user a 429 on the first try.
        if (e instanceof LlmError && e.status === 429 && attempt < RETRY_DELAYS.length) {
          await sleep(RETRY_DELAYS[attempt]);
          continue;
        }
        if (!(e instanceof LlmError) || !isModelMissing(e.status, e.body)) throw e;
        break; // this model id is gone, try the next one
      }
    }
  }
  throw lastError;
}

async function openAiCompatOnce({ llm, messages, tools, onText, temperature = 0.2 }) {
  const base = llm.baseUrl || DEFAULT_BASE[llm.provider];
  if (!base) throw new LlmError(500, `No base URL configured for provider ${llm.provider}`);
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${llm.apiKey}`,
  };
  if (llm.provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/twiggy-genie';
    headers['X-Title'] = 'Twiggy Genie';
  }
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: llm.model,
      messages,
      tools: tools && tools.length ? tools : undefined,
      tool_choice: tools && tools.length ? 'auto' : undefined,
      stream: true,
      stream_options: { include_usage: true },
      temperature,
    }),
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    throw new LlmError(res.status, `${llm.provider} returned ${res.status}: ${body.slice(0, 400)}`, body);
  }

  let text = '';
  let usage = { input_tokens: 0, output_tokens: 0 };
  const calls = new Map();
  for await (const chunk of sseChunks(res.body)) {
    for (const rawLine of chunk.split('\n')) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      const evt = parseJson(data, null);
      if (!evt) continue;
      const delta = evt.choices?.[0]?.delta || {};
      if (delta.content) {
        text += delta.content;
        onText?.(delta.content);
      }
      for (const tc of delta.tool_calls || []) {
        const i = tc.index ?? 0;
        const cur = calls.get(i) || { id: '', name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(i, cur);
      }
      if (evt.usage) {
        usage = {
          input_tokens: evt.usage.prompt_tokens ?? usage.input_tokens,
          output_tokens: evt.usage.completion_tokens ?? usage.output_tokens,
        };
      }
    }
  }
  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, c]) => c.name)
    .map(([i, c]) => ({ id: c.id || `call_${i}_${Date.now()}`, name: c.name, args: parseJson(c.args || '{}') }));
  return { text, toolCalls, usage, model: llm.model, assistantMessage: assistantMessageFor(text, toolCalls) };
}

function assistantMessageFor(text, toolCalls) {
  if (!toolCalls.length) return { role: 'assistant', content: text };
  return {
    role: 'assistant',
    content: text || null,
    tool_calls: toolCalls.map((c) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
    })),
  };
}

/** Convert the internal message list into Gemini contents + system instruction. */
export function toGeminiContents(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: String(m.content ?? '') }] });
    } else if (m.role === 'assistant') {
      const parts = [];
      if (m.content) parts.push({ text: String(m.content) });
      for (const tc of m.tool_calls || []) {
        parts.push({ functionCall: { name: tc.function.name, args: parseJson(tc.function.arguments || '{}') } });
      }
      if (parts.length) contents.push({ role: 'model', parts });
    } else if (m.role === 'tool') {
      const part = {
        functionResponse: { name: m.name || 'tool', response: { result: parseJson(m.content || '{}') } },
      };
      const last = contents[contents.length - 1];
      if (last && last.role === 'user' && last.parts.every((p) => p.functionResponse)) last.parts.push(part);
      else contents.push({ role: 'user', parts: [part] });
    }
  }
  return { system, contents };
}

async function geminiChat({ llm, messages, tools, onText, temperature = 0.2 }) {
  const { system, contents } = toGeminiContents(messages);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(llm.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(llm.apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents,
      systemInstruction: system ? { parts: [{ text: system }] } : undefined,
      tools: tools && tools.length ? [{ functionDeclarations: geminiTools() }] : undefined,
      generationConfig: { temperature },
    }),
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    throw new LlmError(res.status, `gemini returned ${res.status}: ${body.slice(0, 400)}`, body);
  }
  let text = '';
  const usage = { input_tokens: 0, output_tokens: 0 };
  const calls = [];
  for await (const chunk of sseChunks(res.body)) {
    for (const rawLine of chunk.split('\n')) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      const evt = parseJson(data, null);
      if (!evt) continue;
      const cand = evt.candidates?.[0];
      for (const part of cand?.content?.parts || []) {
        if (part.text) {
          text += part.text;
          onText?.(part.text);
        }
        if (part.functionCall) {
          calls.push({
            id: `gem_${calls.length}_${Date.now()}`,
            name: part.functionCall.name,
            args: part.functionCall.args || {},
          });
        }
      }
      if (evt.usageMetadata) {
        usage.input_tokens = evt.usageMetadata.promptTokenCount ?? usage.input_tokens;
        usage.output_tokens = evt.usageMetadata.candidatesTokenCount ?? usage.output_tokens;
      }
    }
  }
  return { text, toolCalls: calls, usage, model: llm.model, assistantMessage: assistantMessageFor(text, calls) };
}

export function createProvider(llm) {
  if (!llm || !llm.provider) return null;
  const isGemini = llm.provider === 'gemini';
  return {
    provider: llm.provider,
    model: llm.model,
    async chat(params) {
      const tools = isGemini ? geminiTools() : openAiTools();
      const fn = isGemini ? geminiChat : openAiCompatChat;
      return fn({ ...params, llm, tools });
    },
  };
}
