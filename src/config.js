import 'dotenv/config';

const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : d;
};

export const PROVIDERS = ['groq', 'gemini', 'openrouter', 'openai', 'mock'];

const KEY_FOR = {
  groq: 'GROQ_API_KEY',
  gemini: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  openai: 'OPENAI_API_KEY',
  mock: 'MOCK_LLM_BASE_URL',
};

const DEFAULT_MODEL = {
  groq: 'llama-3.3-70b-versatile',
  gemini: 'gemini-2.0-flash',
  openrouter: 'google/gemini-2.0-flash-001',
  openai: 'gpt-4o-mini',
  mock: 'mock-model',
};

/**
 * Resolve the LLM provider. LLM_PROVIDER wins; otherwise the first provider
 * that has a key is used. Returns {provider:null} when nothing is configured,
 * which the app reports gracefully instead of crashing.
 */
export function resolveLlm(env = process.env) {
  const explicit = (env.LLM_PROVIDER || '').trim().toLowerCase();
  if (explicit) {
    if (!PROVIDERS.includes(explicit)) {
      return { provider: null, model: null, reason: `LLM_PROVIDER "${explicit}" is not one of ${PROVIDERS.join(', ')}` };
    }
    if (!env[KEY_FOR[explicit]]) {
      return { provider: null, model: null, reason: `LLM_PROVIDER is "${explicit}" but ${KEY_FOR[explicit]} is not set` };
    }
    return {
      provider: explicit,
      model: (env[`${explicit.toUpperCase()}_MODEL`] || DEFAULT_MODEL[explicit]).trim(),
      apiKey: env[KEY_FOR[explicit]],
      baseUrl: (env.LLM_BASE_URL || env[`${explicit.toUpperCase()}_BASE_URL`] || '').trim() || null,
    };
  }
  for (const p of PROVIDERS) {
    if (env[KEY_FOR[p]]) {
      return {
        provider: p,
        model: (env[`${p.toUpperCase()}_MODEL`] || DEFAULT_MODEL[p]).trim(),
        apiKey: env[KEY_FOR[p]],
        baseUrl: (env.LLM_BASE_URL || env[`${p.toUpperCase()}_BASE_URL`] || '').trim() || null,
      };
    }
  }
  return { provider: null, model: null, reason: 'No LLM API key found (set GROQ_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY)' };
}

export function loadConfig(env = process.env) {
  return {
    port: int(env.PORT, 3000),
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').trim() || null,
    dbPath: env.DB_PATH || './data/twiggy.db',
    dataDir: env.DATA_DIR || './data',
    confirmTtlMs: int(env.CONFIRM_TTL_MS, 15 * 60 * 1000),
    highValueThreshold: int(env.HIGH_VALUE_THRESHOLD, 2000),
    deliveryFee: int(env.DELIVERY_FEE, 25),
    taxRate: Number.parseFloat(env.TAX_RATE ?? '0.05'),
    simTickMs: int(env.SIM_TICK_MS, 1000),
    simSteps: {
      ACCEPTED: int(env.SIM_STEP_ACCEPTED_MS, 5000),
      PREPARING: int(env.SIM_STEP_PREPARING_MS, 15000),
      OUT_FOR_DELIVERY: int(env.SIM_STEP_OUT_MS, 25000),
      DELIVERED: int(env.SIM_STEP_DELIVERED_MS, 40000),
    },
    llm: resolveLlm(env),
    // When no LLM key is set, /api/chat can still answer through the scripted
    // planner over the same tools, clearly labelled in the UI. Set
    // SCRIPTED_FALLBACK=false to disable and return 503 instead.
    scriptedFallback: (env.SCRIPTED_FALLBACK ?? 'true') !== 'false',
    tokenTtlMs: int(env.TOKEN_TTL_MS, 30 * 24 * 60 * 60 * 1000),
  };
}
