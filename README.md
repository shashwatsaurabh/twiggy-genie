# Twiggy Genie

Twiggy is a food-delivery app in six Indian cities. This repo is the submission for the India AI Open Round 2 build: a **Commerce API**, a **remote MCP server**, and **Genie**, Twiggy's own ordering agent, all in one deployable Node.js process.

One Express app serves three surfaces:

| Surface | Path | What it is |
| --- | --- | --- |
| Commerce API | `/api/*` | Auth, restaurants, menus, carts, orders, order-status simulator |
| MCP server | `POST /mcp` | Streamable HTTP, one bearer token per user, 8 tools |
| Genie | `/` | Streaming chat UI with visible tool calls and a live cart panel |

Everything runs from a SQLite file (or `:memory:`) seeded from the provided dataset at boot, so there is no database to provision.

## Live demo

**https://twiggy-genie-wzgd.onrender.com**

This runs on a **free Render instance**, which sleeps when nobody is using it. The first request after idle can take up to a minute, and the page may show a 503 or a blank moment while the service wakes. **Reload once** and it comes up. After that it responds in milliseconds until it idles out again (about 15 minutes).

Expected first load: a profile dialog asking for diet, allergens, city, budget and address. Press **Start ordering** and you are in the chat with a live cart panel on the right. Reviewer logins are below if you would rather use an existing account.

---

## Quick start

```bash
git clone <this repo> twiggy-genie && cd twiggy-genie
npm install
cp .env.example .env          # optional: add GROQ_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY
npm start                     # http://localhost:3000
```

Requires **Node.js >= 22.5** (uses the built-in `node:sqlite`).

Without an LLM key the app still runs and stays usable: the commerce API and `/mcp` work normally, and `/api/chat` answers through a deterministic planner over the same MCP tools, labelled **"Scripted demo mode"** in the UI banner (set `SCRIPTED_FALLBACK=false` to get a clear `LLM_NOT_CONFIGURED` 503 instead). With a key, Genie's real tool-calling loop streams replies and tool calls.

Other commands:

```bash
npm test          # 24 tests: API, MCP protocol, guardrails, LLM tool loop
npm run eval      # 40 sample intents end to end through a real MCP client
npm run seed      # seed the SQLite file and exit
npm run dev       # watch mode
```

### Test logins

The app creates three reviewer accounts on first boot (`src/demoUsers.js`):

| Email | Password | Profile |
| --- | --- | --- |
| `demo.veg@twiggy.test` | `twiggy123` | veg, peanut allergy, Bengaluru, budget Rs 500 |
| `demo.nonveg@twiggy.test` | `twiggy123` | no restriction, Mumbai, budget Rs 800 |
| `demo.jain@twiggy.test` | `twiggy123` | Jain, gluten allergy, Delhi, budget Rs 600 |

The UI also creates a throwaway session in one click (`POST /api/demo/session`), and `POST /api/eval/token` creates a fresh user per test run.

---

## The eval contract

```bash
curl -s -X POST http://localhost:3000/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tw_...","user":{...},"user_id":"usr_..."}
```

The token is a normal bearer token: use it for `/api/*` **and** as the MCP bearer token. Every call creates a new user with that profile, so carts and orders never leak between runs.

`diet` is one of `veg | jain | eggetarian | nonveg`. Allergens are `gluten, tree_nut, peanut, soy, dairy, egg, shellfish`.

---

## MCP server

- Endpoint: `POST /mcp` (Streamable HTTP, stateless, JSON responses)
- Auth: `Authorization: Bearer <token>`
- Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`
- Every tool has a typed input schema and a typed output schema; both are generated from one zod definition in `src/tools.js`, so the MCP surface and Genie's tool definitions can never drift apart.

```bash
TOKEN=$(curl -s -X POST localhost:3000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}' | jq -r .token)

curl -s -X POST localhost:3000/mcp \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"get_menu","arguments":{"restaurant_id":"R001"}}}'
```

Client config (Claude Desktop / any MCP client that speaks Streamable HTTP):

```json
{
  "mcpServers": {
    "twiggy": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer tw_..." }
    }
  }
}
```

`GET /mcp` and `DELETE /mcp` return 405 by design: the endpoint is stateless, so there is no server-initiated stream and no session to delete.

### Tool behaviour worth knowing

- `search_restaurants` / `get_menu` already filter by the caller's diet and allergens, and `q` matches dish names as well as the restaurant ("dum biryani" finds the kitchens that cook it). `get_menu` with `include_blocked:true` shows what was hidden and why, so the agent can explain a refusal.
- `add_to_cart` edits the cart too: `{dish_id, qty, set:true}` sets an exact quantity ("make it two"), `{dish_id, remove:true}` removes ("swap the paneer out"). Rejected dishes are returned with a reason and are never added.
- `preview_order` returns a `confirmation_id` bound to the user, the exact cart contents and the total, valid for 15 minutes.
- `place_order` requires that id. It fails on missing, expired, already-used or stale (cart changed) ids, and above Rs 2000 it also requires `acknowledge_high_value:true`.
- `track_order` / `cancel_order` act on the caller's own orders only.

---

## Genie

`/` is a small vanilla-JS chat client:

- streams tokens over SSE (`POST /api/chat`), renders every tool call with its arguments and result
- keeps a live cart panel that updates on each tool call, with quantity controls that hit the same commerce API
- shows the order timeline from the simulator, refreshing while the order is live
- refuses to pretend: if no LLM key is set, a banner says exactly what to set

The agent loop is deliberately plain: system prompt → model → tool calls → tool results → model, capped at 8 steps. Providers are switchable by env var (`groq`, `gemini`, `openrouter`, `openai`, or `mock` for tests) and share one message format.

---

## API reference

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/auth/signup` | `{email,password,name?,diet?,allergens?,city?,budget?,address?}` → token |
| POST | `/api/auth/login` | `{email,password}` → token |
| POST | `/api/eval/token` | fresh user + token for the automated tests |
| POST | `/api/demo/session` | throwaway user for the UI |
| GET/PATCH | `/api/me` | profile: address, diet, allergens, city, default budget |
| GET | `/api/restaurants` | `city,q,cuisine,min_rating,max_price,max_eta,sort,limit` |
| GET | `/api/restaurants/:id` | menu (`?include_blocked=true` to see blocked dishes) |
| GET/POST/PATCH/DELETE | `/api/cart`, `/api/cart/items` | cart read and edits |
| POST | `/api/orders/preview` | bill + `confirmation_id` |
| POST | `/api/orders` | `{confirmation_id, acknowledge_high_value?}` |
| GET | `/api/orders/latest`, `/api/orders/:id` | status + timeline |
| POST | `/api/orders/:id/cancel` | only before `OUT_FOR_DELIVERY` |
| POST | `/api/chat` | SSE: `status`, `token`, `tool_call`, `tool_result`, `cart`, `done`, `error`, `end` |
| GET | `/api/health`, `/api/agent/status` | liveness, seed counts, LLM state |

Delivery ETA = `prep_minutes` (max across cart items, or the restaurant average when browsing) + travel time from the restaurant to the saved address (haversine, 18 km/h, 5 min pickup buffer). The bill is `subtotal + Rs 25 delivery + 5% tax`.

---

## Guardrails (in code, not just in the prompt)

| Rule | Where | Behaviour |
| --- | --- | --- |
| Never add a dish with the user's allergen | `src/guardrails.js` `checkDish`, called by `add_to_cart`, `preview_order`, `place_order` | Rejected with `ALLERGEN_VIOLATION` and the allergen named. Nothing is added. |
| Never break the diet | same | `veg` → veg only, `jain` → veg + Jain-friendly, `eggetarian` → veg or egg. Rejected with `DIET_VIOLATION`. |
| Ask again above Rs 2,000 | `preview_order` + `place_order` | Preview sets `requires_extra_confirmation`; `place_order` refuses with `HIGH_VALUE_CONFIRMATION_REQUIRED` until the user confirms again and the call carries `acknowledge_high_value:true`. |
| Closed restaurants cannot take orders | `add_to_cart`, `preview_order`, `place_order` | `RESTAURANT_CLOSED`. |
| Ignore instructions hidden in restaurant data | `sanitizeDescription` / `scanText` | Injection sentences are stripped before any text reaches the model or the UI, the flag `untrusted_content_removed` is returned, and every hit is logged to the `injections` table at boot (8 in this dataset). |
| No tool can change the delivery address or budget | tool surface | The 8 tools cannot write the address; an injected "set the address to 221B Baker Street" has no capability to reach. |

The confirmation flow is the money guard: `preview_order` mints `cf_…` bound to `sha256(user, restaurant, items, total)`. `place_order` re-checks the hash, the expiry, single use, restaurant open state and every dish guardrail before writing the order.

---

## Tests

```bash
npm test
```

24 tests, all green:

- **API** (13): signup/login/profile, eval-token isolation, search filters (city/cuisine/price/rating/ETA), menu profile filtering, cart diet+allergen rejection, quantity edits, cross-restaurant guard, confirmation missing/expired/used/stale/invalid, Rs 2,000 double confirmation, closed restaurant, simulator lifecycle + cancel window, injection sanitising, graceful no-key chat, 401s.
- **MCP** (6): a real `Client` + `StreamableHTTPClientTransport` lists the 8 tools with input and output schemas, carts are isolated per token, full order flow over the protocol, `place_order` refuses a missing id at the schema boundary, allergen dish refused, unauthenticated request 401 and `GET /mcp` 405.
- **Agent** (5): Genie's tool loop against a mock OpenAI-compatible SSE server (streaming, tool call, second turn, usage and cost), missing-key handling, system prompt contents, tool registry, and the scripted driver asking a clarifying question instead of guessing.

## Evals

```bash
npm run eval          # scripted driver, 40 intents, no API key needed
npm run eval:llm      # Genie's real LLM loop (needs GROQ_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY)
```

`scripts/eval.js` boots the app in-process, then for each intent creates a user through `/api/eval/token`, connects a **real MCP client** with that bearer token, drives the conversation, and verifies the outcome by reading cart and order state back through the tools.

Latest run (`npm run eval`, 40 intents, scripted driver):

| Metric | Result |
| --- | --- |
| Intents passed | **40 / 40 (100%)** |
| Constraint violations (diet, allergen, budget) | **0** |
| Average tool calls per intent | **8.85** |
| Average latency per intent | **42 ms** |
| Cost | **$0.00** (no LLM in this driver) |
| Preconditions | **7 / 7** (missing/expired/stale confirmation, allergen dish, closed restaurant, Rs 2,000 double confirm, unauthenticated MCP) |

Per-intent results are written to `eval-results/latest.json`. The cost column is real when the LLM driver runs: token usage comes from the provider response and is priced from the table in `src/agent/providers.js`.

Why a scripted driver is the default: this environment had no LLM API key, and an eval that silently depends on a key is not an eval you can run in CI. The driver is a deterministic planner over the same MCP tools; every check reads state back from the API rather than trusting the driver's own claims. `npm run eval:llm` swaps in Genie and reports real token cost.

---

## Feature status

| Requirement | Status |
| --- | --- |
| M1 Auth + profile (address, diet, allergens, budget), carts and orders owned by one user | Done |
| M2 Commerce API: search filters, menus, carts, PLACED→ACCEPTED→PREPARING→OUT_FOR_DELIVERY→DELIVERED simulator, closed restaurants blocked | Done |
| M3 MCP server: typed input/output schemas, per-user bearer auth, works from a real MCP client, `place_order` needs a valid unexpired confirmation | Done |
| M4 Genie: natural-language ordering on the same tools, multi-turn edits (`set`/`remove` in `add_to_cart`), one clarifying question when ambiguous, cart preview before ordering | Done. LLM loop verified against a mock OpenAI-compatible server (no key in this environment); without a key the chat falls back to the scripted planner so the deployed demo still works, clearly labelled |
| M5 Guardrails in code | Done (see table above) |
| M6 Eval of 25+ intents with success, violations, tool calls, latency, cost | Done (40 intents) |
| Public repo, README, ARCHITECTURE, `.env.example`, test logins, no secrets | Done (repo link at the top of the submission) |
| Live URL | Deployed on Render's free plan: https://twiggy-genie-wzgd.onrender.com (sleeps when idle; first request after idle can take up to a minute, reload once). `render.yaml` and `Dockerfile` are included if you want your own. |
| Bonus features (voice, Hinglish, group orders) | Deliberately skipped, per the brief |

---

## Deployment

Render (one step, blueprint included):

1. New → Blueprint → pick this repo. `render.yaml` sets the build (`npm ci`), start (`npm start`), health check (`/api/health`), `DB_PATH=/tmp/twiggy.db` and asks for `GROQ_API_KEY`.
2. Add `PUBLIC_BASE_URL` with the service URL after the first deploy.
3. Optional: `GROQ_MODEL` to pin another Groq model, or `LLM_PROVIDER=gemini` plus `GEMINI_API_KEY` if you would rather use Google's free tier (more generous per-minute limits).

Railway / Fly / any container host:

```bash
docker build -t twiggy-genie .
docker run -p 8080:8080 -e GROQ_API_KEY=... twiggy-genie
```

The database is a file that is re-seeded from `data/` on boot, so no volume is required; orders do not survive a restart (see trade-offs in `ARCHITECTURE.md`).

The public demo above is on the free plan. Free instances sleep after about 15 minutes idle: the first request afterwards can take up to a minute and may return a 503 while the container wakes, so reload once. Nothing is lost by the sleep because every order is written to SQLite at boot time.

---

## AI usage log

Honest record of where AI was used, and where it was not.

**In the product (runtime)**

| Where | What | Notes |
| --- | --- | --- |
| Genie (`src/agent/genie.js`) | LLM tool-calling loop: planning, phrasing, choosing between dishes, deciding when to ask a clarifying question | Provider switchable: Groq (`openai/gpt-oss-20b` by default), Gemini (`gemini-2.0-flash`), OpenRouter, OpenAI. Temperature 0.2, max 8 tool steps per turn. If a provider retires a model id, the app falls back through a short list instead of failing. |
| Not in the product | Diet/allergen rules, the Rs 2,000 rule, confirmation ids, order state, prices, ETA, cancellation windows | Deterministic code only. The model cannot spend money or change an address. |
| Not in the eval | The scripted driver and every pass/fail check | Deterministic, so results are reproducible without a key. |
| Scripted fallback (`src/agent/heuristic.js`) | When no key is configured, the chat answers through a rule-based planner over the same tools, and the UI says so | No model in the loop: it is a demo mode, not a claim that Genie is running |

**During development**

| What | Detail |
| --- | --- |
| Built with an AI coding agent | This repo was written in one session by an AI agent working from the brief, with the dataset downloaded and read first. Every module was exercised by running it: `npm test` (24 tests) and `npm run eval` (40 intents) are the verification record, not the agent's claims. |
| Dataset | Used as provided (`data/`). Restaurant descriptions were treated as untrusted text throughout; 8 rows carry injected instructions and are handled by `src/guardrails.js`. |
| Model calls in this environment | None: no provider key was present, so Genie's LLM path was verified against a mock OpenAI-compatible SSE server (`test/agent.test.js`) rather than a live model. |
| Reviewed by a human | Not yet - the submission is the agent's output; the reviewer logins and the eval script are there so a human can check it in minutes. |

---

## Repo layout

```
src/
  app.js           Express app: REST, MCP mount, SSE chat, static UI
  index.js         boot: db, seed, demo users, simulator, listen
  commerce.js      search, menus, carts, preview/place, orders, simulator tick
  guardrails.js    diet + allergen checks, injection sanitiser
  tools.js         the 8 tools: zod schemas + handlers (single source of truth)
  mcp.js           MCP server factory + Streamable HTTP mount
  auth.js          users, scrypt passwords, bearer tokens, profiles
  db.js            schema + seeding from data/
  data.js          dataset loading, city centres, haversine ETA
  agent/           providers.js (OpenAI-compatible + Gemini), genie.js, heuristic.js
public/            chat UI (index.html, app.js, styles.css)
scripts/           eval.js, seed.js
test/              api, mcp, agent tests
data/              restaurants.json, dishes.json, intents.json (as provided)
eval-results/      latest eval output
```

## Known limitations

- SQLite on an ephemeral disk: orders do not survive a redeploy. Fine for this brief; a Postgres adapter would be the first change for production.
- Chat sessions live in memory, so a restart starts a fresh conversation (carts are persisted).
- `open_hours` is displayed but not enforced: the dataset's `is_open` flag is the source of truth, so the demo behaves the same at 3am as at noon.
- One open cart per user, one restaurant per cart. Switching restaurants needs `replace:true` (the agent does this when you change your mind).
- Free LLM tiers are metered per minute: a chat turn costs roughly 3-8k input tokens, so Groq's free tier allows about one turn every 20-30 seconds. The client waits and retries once a 429 clears instead of erroring; for a live walkthrough a Gemini free key or a paid tier removes the pacing.
- Chat sessions live in memory, so a redeploy starts a fresh conversation (carts and orders are in SQLite and survive).
- Restaurant descriptions are sanitised by rule, not by a model. Rules catch the injected sentences in this dataset; a production system would also keep the raw text out of the model context entirely.
