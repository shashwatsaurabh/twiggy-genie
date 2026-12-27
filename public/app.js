const $ = (sel) => document.querySelector(sel);
const money = (n) => `Rs ${Number(n || 0).toLocaleString('en-IN')}`;

const state = {
  token: localStorage.getItem('twiggy_token') || null,
  user: null,
  sessionId: localStorage.getItem('twiggy_session') || `s_${Math.random().toString(36).slice(2, 10)}`,
  busy: false,
  orderPoll: null,
  tools: [],
};

localStorage.setItem('twiggy_session', state.sessionId);

function toast(message, kind = 'warn') {
  const el = $('#banner');
  el.textContent = message;
  el.classList.remove('hidden');
  el.style.borderColor = kind === 'error' ? '#6b2b2b' : '#4a3a12';
  el.style.background = kind === 'error' ? '#2a1414' : '#2a2210';
  el.style.color = kind === 'error' ? '#f3b3b1' : '#f6d98a';
}
function clearToast() {
  $('#banner').classList.add('hidden');
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// ---------- profile ----------
function fillProfileForm(user) {
  const form = $('#profile-form');
  form.diet.value = user?.diet || 'veg';
  form.city.value = user?.city || 'Bengaluru';
  form.budget.value = user?.default_budget || 500;
  form.address.value = user?.address || '';
  const mine = new Set(user?.allergens || []);
  for (const box of form.querySelectorAll('input[name="allergens"]')) box.checked = mine.has(box.value);
  $('#profile-title').textContent = user ? 'Your profile' : 'Set up your profile';
  $('#profile-save').textContent = user ? 'Save' : 'Start ordering';
}

function profilePayload() {
  const form = $('#profile-form');
  return {
    diet: form.diet.value,
    city: form.city.value,
    default_budget: Number(form.budget.value) || 500,
    address: form.address.value.trim() || undefined,
    allergens: [...form.querySelectorAll('input[name="allergens"]:checked')].map((b) => b.value),
  };
}

function renderProfileChip() {
  if (!state.user) {
    $('#profile-chip').textContent = 'Set up';
    return;
  }
  const bits = [state.user.diet];
  if (state.user.allergens?.length) bits.push(`no ${state.user.allergens.join('/')}`);
  bits.push(state.user.city);
  $('#profile-chip').textContent = bits.join(' · ');
}

async function loadUser() {
  if (!state.token) return false;
  const { ok, data } = await api('/api/me');
  if (!ok) {
    state.token = null;
    localStorage.removeItem('twiggy_token');
    return false;
  }
  state.user = data.user;
  renderProfileChip();
  return true;
}

async function saveProfile(event) {
  event.preventDefault();
  const payload = profilePayload();
  if (state.user) {
    const { ok, data } = await api('/api/me', { method: 'PATCH', body: payload });
    if (!ok) return toast(data.error?.message || 'Could not save profile', 'error');
    state.user = data.user;
  } else {
    const { ok, data } = await api('/api/demo/session', { method: 'POST', body: payload });
    if (!ok) return toast(data.error?.message || 'Could not start a session', 'error');
    state.token = data.token;
    localStorage.setItem('twiggy_token', data.token);
    state.user = data.user;
    clearToast();
  }
  renderProfileChip();
  $('#profile-dialog').close();
  await Promise.all([refreshCart(), refreshOrder()]);
}

// ---------- chat ----------
function addUserMessage(text) {
  const el = document.createElement('article');
  el.className = 'msg user';
  el.innerHTML = '<div class="bubble"></div>';
  el.querySelector('.bubble').textContent = text;
  $('#messages').append(el);
  scrollDown();
}

function addAssistantBubble() {
  const el = document.createElement('article');
  el.className = 'msg assistant';
  el.innerHTML = '<div class="bubble typing"></div>';
  $('#messages').append(el);
  scrollDown();
  return el.querySelector('.bubble');
}

function addToolCard(name, args) {
  const el = document.createElement('details');
  el.className = 'tool';
  const pretty = JSON.stringify(args || {}, null, 2);
  el.innerHTML = `<summary><span class="name"></span><span class="args muted small"></span><span class="state">running</span></summary><pre></pre>`;
  el.querySelector('.name').textContent = name;
  el.querySelector('.args').textContent = summarizeArgs(args);
  el.querySelector('pre').textContent = pretty;
  $('#messages').append(el);
  scrollDown();
  const card = { el, name, done: false };
  state.tools.push(card);
  return card;
}

function summarizeArgs(args) {
  if (!args) return '';
  if (args.restaurant_id && !args.items) return args.restaurant_id;
  if (args.items) return args.items.map((i) => `${i.remove ? 'remove ' : ''}${i.dish_id}${i.qty ? ` x${i.qty}` : ''}`).join(', ');
  if (args.q) return `"${args.q}"`;
  if (args.confirmation_id) return args.confirmation_id.slice(0, 12);
  return '';
}

function finishToolCard(result) {
  const card = [...state.tools].reverse().find((c) => !c.done && c.name === result.name);
  if (!card) return;
  card.done = true;
  const stateEl = card.el.querySelector('.state');
  stateEl.textContent = result.ok ? result.summary || 'ok' : result.code || 'failed';
  stateEl.className = `state ${result.ok ? 'ok' : 'bad'}`;
  if (!result.ok && result.message) {
    const pre = card.el.querySelector('pre');
    pre.textContent += `\n\n// ${result.code}: ${result.message}`;
  }
  card.el.open = false;
}

function scrollDown() {
  const box = $('#messages');
  box.scrollTop = box.scrollHeight;
  requestAnimationFrame(() => {
    box.scrollTop = box.scrollHeight;
  });
}

async function send(text) {
  if (state.busy || !text.trim()) return;
  if (!state.token) {
    fillProfileForm(null);
    $('#profile-dialog').showModal();
    return;
  }
  state.busy = true;
  $('#send').disabled = true;
  $('#input').value = '';
  addUserMessage(text);
  let bubble = null;
  let textBuf = '';

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ message: text, session_id: state.sessionId }),
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      const msg = data.error?.message || `Chat failed (${res.status})`;
      toast(data.error?.hint ? `${msg}. ${data.error.hint}` : msg, 'error');
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        handleEvent(raw);
      }
    }
  } catch (e) {
    toast(`Connection problem: ${e.message}`, 'error');
  } finally {
    state.busy = false;
    $('#send').disabled = false;
    if (bubble) {
      bubble.classList.remove('typing');
      if (!textBuf.trim()) bubble.textContent = '(no reply)';
    }
    $('#input').focus();
  }

  function handleEvent(raw) {
    let event = 'message';
    const dataLines = [];
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    const data = dataLines.length ? JSON.parse(dataLines.join('\n')) : {};

    if (event === 'token') {
      if (!bubble) bubble = addAssistantBubble();
      textBuf += data.text;
      bubble.textContent = textBuf;
      scrollDown();
    } else if (event === 'tool_call') {
      if (bubble) {
        bubble.classList.remove('typing');
        bubble = null;
        textBuf = '';
      }
      addToolCard(data.name, data.args);
    } else if (event === 'tool_result') {
      finishToolCard(data);
    } else if (event === 'cart') {
      renderCart(data);
    } else if (event === 'error') {
      toast(data.message || 'Something went wrong', 'error');
    } else if (event === 'done') {
      if (data.tool_calls != null && bubble) {
        const meta = document.createElement('p');
        meta.className = 'muted small';
        meta.textContent = `${data.tool_calls} tool calls · ${data.provider || ''} ${data.model || ''} · $${(data.cost_usd ?? 0).toFixed(5)}`;
        bubble.append(meta);
      }
      refreshOrder();
    } else if (event === 'end') {
      refreshCart();
    }
  }
}

// ---------- cart ----------
function renderCart(cart) {
  if (!cart) return;
  $('#cart-count').textContent = String(cart.item_count ?? 0);
  $('#cart-restaurant').textContent = cart.restaurant ? `${cart.restaurant.name}${cart.restaurant.is_open ? '' : ' (closed)'}` : '';
  const list = $('#cart-items');
  list.innerHTML = '';
  for (const item of cart.items || []) {
    const li = document.createElement('li');
    const tags = [item.veg_type, item.spice_level ? `spice ${item.spice_level}` : null, (item.allergens || []).join(', ')].filter(Boolean).join(' · ');
    li.innerHTML = `
      <div>
        <div class="line-name"></div>
        <div class="line-meta"></div>
      </div>
      <div class="qty">
        <button type="button" data-act="dec" aria-label="Decrease">−</button>
        <span class="n"></span>
        <button type="button" data-act="inc" aria-label="Increase">+</button>
      </div>
      <button type="button" class="line-remove">remove</button>
      <div class="line-meta" style="text-align:right"></div>`;
    li.querySelector('.line-name').textContent = item.name;
    li.querySelector('.line-meta').textContent = tags;
    li.querySelector('.n').textContent = String(item.qty);
    li.querySelector('.line-meta:last-child').textContent = money(item.line_total);
    li.querySelector('[data-act="dec"]').onclick = () => setQty(item.dish_id, item.qty - 1);
    li.querySelector('[data-act="inc"]').onclick = () => setQty(item.dish_id, item.qty + 1);
    li.querySelector('.line-remove').onclick = () => setQty(item.dish_id, 0);
    list.append(li);
  }
  $('#cart-empty').classList.toggle('hidden', (cart.items || []).length > 0);
  $('#cart-totals').classList.toggle('hidden', (cart.items || []).length === 0);
  $('#t-subtotal').textContent = money(cart.subtotal);
  $('#t-delivery').textContent = money(cart.delivery_fee);
  $('#t-taxes').textContent = money(cart.taxes);
  $('#t-total').textContent = money(cart.total);
  $('#t-eta').textContent = cart.eta_minutes ? `${cart.eta_minutes} min` : '-';

  const budgetBox = $('#budget');
  if (cart.budget) {
    budgetBox.classList.remove('hidden');
    const pct = Math.min(100, Math.round((cart.total / cart.budget) * 100));
    const fill = $('#budget-fill');
    fill.style.width = `${pct}%`;
    fill.classList.toggle('over', cart.over_budget);
    $('#budget-label').textContent = cart.over_budget
      ? `${money(cart.total)} is over your ${money(cart.budget)} budget`
      : `${money(cart.total)} of ${money(cart.budget)} budget`;
  } else {
    budgetBox.classList.add('hidden');
  }
}

async function setQty(dishId, qty) {
  const { ok, data } = await api('/api/cart/items', { method: 'PATCH', body: { dish_id: dishId, qty } });
  if (!ok) return toast(data.error?.message || 'Could not update the cart', 'error');
  renderCart(data.cart);
}

async function refreshCart() {
  if (!state.token) return;
  const { ok, data } = await api('/api/cart');
  if (ok) renderCart(data);
}

// ---------- order ----------
const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const STEP_LABEL = {
  PLACED: 'Order placed',
  ACCEPTED: 'Restaurant accepted',
  PREPARING: 'Being prepared',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

function renderOrder(order) {
  const pill = $('#order-status');
  const body = $('#order-body');
  if (!order) {
    pill.textContent = 'none';
    pill.className = 'pill muted';
    body.className = 'empty';
    body.textContent = 'No order yet.';
    return;
  }
  pill.textContent = order.status.toLowerCase().replace(/_/g, ' ');
  pill.className = `pill${['DELIVERED', 'CANCELLED'].includes(order.status) ? ' muted' : ''}`;
  body.className = '';
  body.innerHTML = `
    <div class="order-meta"><span class="muted small" id="o-rest"></span><span id="o-total"></span></div>
    <ul class="timeline" id="o-timeline"></ul>
    <div class="order-meta"><span class="muted small" id="o-eta"></span><span class="muted small" id="o-id"></span></div>`;
  $('#o-rest').textContent = order.restaurant?.name || '';
  $('#o-total').textContent = money(order.total);
  $('#o-eta').textContent = order.status === 'DELIVERED' ? 'delivered' : order.can_cancel ? `ETA ${order.eta_minutes} min` : 'on its way';
  $('#o-id').textContent = order.id;

  const seen = new Map((order.timeline || []).map((t) => [t.status, t.at]));
  const list = $('#o-timeline');
  const flow = order.status === 'CANCELLED' ? [...STEPS.slice(0, 3), 'CANCELLED'] : STEPS;
  for (const step of flow) {
    const li = document.createElement('li');
    const at = seen.get(step);
    const done = Boolean(at) && step !== order.status;
    const current = step === order.status;
    li.className = `${done ? 'done' : ''} ${current ? 'current' : ''}`;
    li.innerHTML = `<span class="dot"></span><span class="label"></span><span class="when"></span>`;
    li.querySelector('.label').textContent = STEP_LABEL[step] || step;
    li.querySelector('.when').textContent = at ? new Date(at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '';
    list.append(li);
  }
}

async function refreshOrder() {
  if (!state.token) return;
  const { ok, data } = await api('/api/orders/latest');
  renderOrder(ok ? data.order : null);
  const active = ok && data.order && !['DELIVERED', 'CANCELLED'].includes(data.order.status);
  if (active && !state.orderPoll) {
    state.orderPoll = setInterval(refreshOrder, 4000);
  } else if (!active && state.orderPoll) {
    clearInterval(state.orderPoll);
    state.orderPoll = null;
  }
}

// ---------- wiring ----------
$('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  send($('#input').value);
});

$('#suggestions').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-prompt]');
  if (btn) send(btn.dataset.prompt);
});

$('#profile-btn').addEventListener('click', () => {
  fillProfileForm(state.user);
  $('#profile-dialog').showModal();
});
$('#profile-cancel').addEventListener('click', () => $('#profile-dialog').close());
$('#profile-form').addEventListener('submit', saveProfile);

$('#mcp-btn').addEventListener('click', () => {
  const origin = window.location.origin;
  $('#mcp-snippet').textContent = `# 1. get a token (creates a fresh user with this profile)
curl -s -X POST ${origin}/api/eval/token \\
  -H 'content-type: application/json' \\
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

# 2. connect an MCP client to the streamable HTTP endpoint
POST ${origin}/mcp
Authorization: Bearer <token>

# tools: search_restaurants, get_menu, add_to_cart, view_cart,
#        preview_order, place_order, track_order, cancel_order`;
  $('#mcp-dialog').showModal();
});
$('#mcp-close').addEventListener('click', () => $('#mcp-dialog').close());

async function boot() {
  // Dev convenience: /?token=tw_... signs the browser into an existing session.
  const params = new URLSearchParams(window.location.search);
  const urlToken = params.get('token');
  if (urlToken) {
    state.token = urlToken;
    localStorage.setItem('twiggy_token', urlToken);
    window.history.replaceState({}, '', window.location.pathname);
  }
  const status = await api('/api/agent/status');
  if (!status.data.configured) {
    toast(
      status.data.mode === 'scripted'
        ? 'Scripted demo mode: no LLM key is set, so replies come from a deterministic planner over the same MCP tools. Add GROQ_API_KEY (or GEMINI / OPENROUTER) for real Genie replies.'
        : `Genie needs an LLM key: ${status.data.message} The commerce API and /mcp work without it.`,
      'warn',
    );
  }
  const restored = await loadUser();
  if (!restored) {
    fillProfileForm(null);
    $('#profile-dialog').showModal();
  } else {
    await Promise.all([refreshCart(), refreshOrder()]);
  }
  // Deep link: /?ask=... sends the first message automatically.
  const ask = params.get('ask');
  if (ask && restored) setTimeout(() => send(ask), 250);
}

boot();
