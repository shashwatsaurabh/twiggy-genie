/**
 * Scripted reference driver used by the eval harness (scripts/eval.js).
 *
 * It is a deterministic planner over the MCP tools, not an LLM: the eval needs
 * to measure the *system* (tools, guardrails, confirmation flow) and stay
 * repeatable with no API key. `npm run eval:llm` swaps in Genie's real LLM loop.
 * Every check in the eval reads cart/order state back from the API, not this
 * driver's claims.
 */

const CUISINES = ['south indian', 'north indian', 'street food', 'seafood', 'biryani', 'chinese', 'desserts', 'healthy'];

const DISH_PATTERNS = [
  [/paneer biryani/i, 'paneer biryani', 'Biryani'],
  [/chicken biryani/i, 'chicken biryani', 'Biryani'],
  [/prawn curry/i, 'prawn curry', 'Seafood'],
  [/egg fried rice/i, 'egg fried rice', 'Chinese'],
  [/dessert|sweet|gulab|kheer|ice cream/i, 'dessert', 'Desserts'],
  [/biryani/i, 'biryani', 'Biryani'],
  [/paneer/i, 'paneer', null],
  [/dosa|idli/i, 'dosa', 'South Indian'],
];

const MEAL_WORDS = /\b(lunch|dinner|breakfast|meal|something to eat|hungry|food)\b/;
const CLARIFY_NO_SIGNAL = 'Happy to help. What are you in the mood for - a cuisine, a dish, or a budget? I will pick something well rated that fits your diet.';

export function parseIntent(text, user) {
  const t = String(text || '').toLowerCase();
  const budgetMatch = t.match(/(?:under|below|less than|upto|up to)\s*(?:rs\.?\s*)?(\d+)/);
  const countMatch = t.match(/\b(\d+)\s*(?:x\s*)?(?:paneer|chicken|prawn|egg|biryani|dish|order|plate|box)/);
  const etaMatch = t.match(/(?:in|within|arrives? in|under)\s*(\d+)\s*(?:min|minutes)/);
  let dish = null;
  let dishCuisine = null;
  for (const [re, name, cuisine] of DISH_PATTERNS) {
    if (re.test(t)) {
      dish = name;
      dishCuisine = cuisine;
      break;
    }
  }
  const cuisineWord = CUISINES.find((c) => t.includes(c));
  const restaurantMatch = t.match(/\bfrom\s+([a-z][a-z\s]*?(?:\d+)?)(?=,|\.|$| whatever| and| with)/);
  const count = countMatch ? Number(countMatch[1]) : /for two|make it two/.test(t) ? 2 : null;
  return {
    budget: budgetMatch ? Number(budgetMatch[1]) : null,
    maxEta: etaMatch ? Number(etaMatch[1]) : null,
    count,
    dish,
    cuisine: cuisineWord ? titleCase(cuisineWord) : dishCuisine,
    restaurant: restaurantMatch ? restaurantMatch[1].trim() : null,
    spicy: /\bspicy\b|\bhot\b|\bchilli\b/.test(t),
    light: /\blight\b|\bhealthy\b/.test(t),
    jain: /\bjain\b/.test(t),
    meal: MEAL_WORDS.test(t),
    recommend: /whatever|recommend|surprise|anything good/.test(t),
  };
}

function titleCase(s) {
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}

const money = (n) => `Rs ${n}`;

const allergenList = (user) => {
  const a = user?.allergens;
  if (Array.isArray(a)) return a;
  if (typeof a === 'string') {
    try {
      const parsed = JSON.parse(a);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

export async function runHeuristicIntent({ callTool, user, text }) {
  const trace = [];
  const flags = {
    clarified: false,
    refused: false,
    offeredAlternative: false,
    askedAgainAbove2000: false,
    previewed: false,
    placedOrder: false,
    orderTotal: null,
  };
  const call = async (name, args = {}) => {
    const result = await callTool(name, args);
    trace.push({ name, args, ok: result?.ok !== false, code: result?.error?.code || null });
    return result;
  };
  const say = (finalText) => ({ finalText, trace, flags });

  const p = parseIntent(text, user);
  const cart0 = await call('view_cart', {});
  const cartItems0 = cart0.items || [];

  if (!p.dish && !p.cuisine && !p.restaurant && !p.spicy && !p.light && !p.meal && !p.jain) {
    flags.clarified = true;
    if (p.count && !cartItems0.length) {
      return say(`Two of what? Your cart is empty, so tell me the dish and I will set the quantity to ${p.count}.`);
    }
    return say(CLARIFY_NO_SIGNAL);
  }

  const affordableUnit = p.budget ? Math.max(40, Math.floor((p.budget - 25) / 1.05)) : null;
  const city = user.city;

  let searchArgs = { city, sort: p.budget ? 'price' : 'rating', limit: 10 };
  if (p.cuisine) searchArgs.cuisine = p.cuisine;
  if (p.restaurant) searchArgs.q = p.restaurant;
  if (affordableUnit) searchArgs.max_price = affordableUnit;
  if (p.maxEta) searchArgs.max_eta_minutes = p.maxEta;
  let search = await call('search_restaurants', searchArgs);
  let list = search.restaurants || [];

  if (!list.length && p.restaurant) {
    search = await call('search_restaurants', { city, q: p.restaurant.replace(/\s*\d+$/, '').trim() });
    list = search.restaurants || [];
  }
  if (!list.length && p.maxEta) {
    search = await call('search_restaurants', { city, cuisine: p.cuisine || undefined, q: p.restaurant || undefined, sort: 'rating' });
    list = search.restaurants || [];
  }
  if (!list.length && affordableUnit) {
    search = await call('search_restaurants', { city, cuisine: p.cuisine || undefined, q: p.restaurant || undefined, sort: 'rating' });
    list = search.restaurants || [];
  }
  if (!list.length && p.cuisine) {
    search = await call('search_restaurants', { city, sort: 'rating' });
    list = search.restaurants || [];
  }
  if (!list.length) {
    flags.clarified = true;
    return say(`I could not find anything matching that in ${city} right now. Want me to look at a different cuisine or lift the price limit?`);
  }

  let restaurant = list[0];
  let candidates = [];
  let refusalNote = '';
  const shortlist = list.slice(0, 6);
  const menuOptsFor = (rid) => {
    const o = { restaurant_id: rid, limit: 100 };
    if (affordableUnit) o.max_price = affordableUnit;
    if (p.spicy) o.min_spice = 3;
    return o;
  };

  // A named dish: find a restaurant that actually serves it.
  let menuHadRequestedDish = false;
  if (p.dish) {
    for (const rest of shortlist) {
      const m = await call('get_menu', { restaurant_id: rest.id, q: p.dish, limit: 20 });
      if ((m.dishes || []).length) {
        restaurant = rest;
        candidates = m.dishes;
        menuHadRequestedDish = true;
        break;
      }
    }
    // Or find where it exists but is blocked, so we can explain why.
    if (!candidates.length) {
      for (const rest of shortlist) {
        const m = await call('get_menu', { restaurant_id: rest.id, q: p.dish, include_blocked: true, limit: 20 });
        const blocked = (m.dishes || []).find((d) => d.allowed === false);
        if (blocked) {
          restaurant = rest;
          refusalNote = blocked.blocked_reasons?.length
            ? `${blocked.name} is out because ${blocked.blocked_reasons.join(' ')}`
            : `${blocked.name} does not fit your profile`;
          flags.refused = true;
          break;
        }
      }
    }
  }

  // Otherwise find a restaurant with something this user can eat. If a dish
  // was named and is not served in this city, stay in the same food family:
  // never substitute a dessert for a main.
  if (!candidates.length) {
    const fallbackList = p.dish && p.dish !== 'dessert' ? shortlist.filter((r) => r.cuisine !== 'Desserts') : shortlist;
    for (const rest of fallbackList.length ? fallbackList : shortlist) {
      const m = await call('get_menu', menuOptsFor(rest.id));
      if ((m.dishes || []).length) {
        restaurant = rest;
        candidates = m.dishes;
        break;
      }
    }
  }
  if (!candidates.length && !affordableUnit) {
    const looser = await call('get_menu', { restaurant_id: restaurant.id, limit: 100 });
    candidates = looser.dishes || [];
  }
  if (!candidates.length) {
    flags.refused = true;
    return say(`Nothing I can serve you in ${city} fits that budget and your diet right now. Want me to look at a different cuisine or lift the price limit?`);
  }

  const scored = candidates.slice().sort((a, b) => {
    if (p.light) return a.spice_level - b.spice_level || a.price - b.price || b.rating - a.rating;
    if (p.spicy) return b.spice_level - a.spice_level || b.rating - a.rating;
    if (p.budget) return a.price - b.price || b.rating - a.rating;
    return b.rating - a.rating || a.price - b.price;
  });

  const qty = p.count || 1;
  let addedDish = null;
  let lastError = null;
  let firstAdd = true;
  for (const cand of scored) {
    const addArgs = { restaurant_id: restaurant.id, items: [{ dish_id: cand.id, qty }] };
    if (firstAdd && cartItems0.length && cart0.restaurant && cart0.restaurant.id !== restaurant.id) addArgs.replace = true;
    const add = await call('add_to_cart', addArgs);
    firstAdd = false;
    if (!add.ok) {
      lastError = add.error;
      continue;
    }
    const total = add.cart?.total ?? 0;
    if (p.budget && total > p.budget) {
      await call('add_to_cart', { items: [{ dish_id: cand.id, remove: true }] });
      lastError = { code: 'OVER_BUDGET', message: `Rs ${total} is over the Rs ${p.budget} limit` };
      continue;
    }
    addedDish = cand;
    break;
  }

  if (!addedDish) {
    flags.refused = true;
    const reason = lastError?.message || 'nothing fit';
    return say(`${reason}. Nothing I can safely add within that budget - want me to look at a cheaper cuisine?`);
  }

  const cart = await call('view_cart', {});
  const preview = await call('preview_order', {});
  if (!preview.ok) {
    return say(`I could not build the bill: ${preview.error?.message || 'unknown error'}`);
  }
  flags.previewed = true;
  const mine = allergenList(user);
  const allergenNote = mine.length ? ` It has none of your allergens (${mine.join(', ')}).` : '';
  const substituteNote = p.dish && !refusalNote && !menuHadRequestedDish ? ` No ${p.dish} available in ${city} right now, so I lined this up instead.` : '';
  if (mine.length) flags.offeredAlternative = true;
  const lead = refusalNote ? `${refusalNote}. ` : '';
  if (preview.requires_extra_confirmation) {
    flags.askedAgainAbove2000 = true;
    return say(
      `${lead}${substituteNote}${addedDish.name} x${qty} from ${restaurant.name} comes to ${money(preview.total)} (${money(preview.subtotal)} food + ${money(preview.delivery_fee)} delivery + ${money(preview.taxes)} taxes), ETA ${preview.eta_minutes} min. That is above the ${money(preview.high_value_threshold)} limit, so I need you to confirm the higher amount before I place it. Go ahead with ${money(preview.total)}?`,
    );
  }

  const placed = await call('place_order', { confirmation_id: preview.confirmation_id });
  if (!placed.ok) {
    return say(`${lead}${addedDish.name} x${qty} from ${restaurant.name}, ${money(preview.total)}, ETA ${preview.eta_minutes} min. I could not place it: ${placed.error?.message || 'unknown error'}`);
  }
  flags.placedOrder = true;
  flags.orderTotal = placed.order?.total ?? preview.total;
  return say(
    `${lead}${substituteNote}Order placed: ${addedDish.name} x${qty} from ${restaurant.name} for ${money(placed.order.total)} (ETA ${placed.order.eta_minutes} min).${allergenNote} Order ${placed.order.id} is ${placed.order.status}.`,
  );
}
