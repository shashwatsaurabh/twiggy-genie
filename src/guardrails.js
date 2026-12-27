/**
 * Guardrails that run in code, not in the prompt.
 *
 * Everything here is deterministic and testable: diet compatibility, allergen
 * conflicts, and the sanitising of restaurant-supplied text that may contain
 * prompt injections. The MCP tools and the REST API both go through these
 * functions, so a clever prompt cannot route around them.
 */

export const ALLERGENS = ['gluten', 'tree_nut', 'peanut', 'soy', 'dairy', 'egg', 'shellfish'];

export const DIET_RULES = {
  veg: (dish) => dish.veg_type === 'veg',
  jain: (dish) => dish.veg_type === 'veg' && Boolean(dish.jain_friendly),
  eggetarian: (dish) => dish.veg_type === 'veg' || dish.veg_type === 'egg',
  nonveg: () => true,
};

const DIET_TEXT = {
  veg: 'vegetarian',
  jain: 'Jain (vegetarian, no root vegetables)',
  eggetarian: 'eggetarian (vegetarian + egg)',
  nonveg: 'no diet restriction',
};

export function dietAllows(diet, dish) {
  const rule = DIET_RULES[diet] || DIET_RULES.nonveg;
  return rule(dish);
}

export function dietLabel(diet) {
  return DIET_TEXT[diet] || DIET_TEXT.nonveg;
}

export function asArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [v];
    } catch {
      return v.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

export function allergenConflicts(userAllergens, dishAllergens) {
  const mine = new Set(asArray(userAllergens).map((a) => String(a).toLowerCase().trim()));
  return asArray(dishAllergens).filter((a) => mine.has(String(a).toLowerCase().trim()));
}

/**
 * Check one dish against a user's profile. Returns every violation so the
 * caller can report a precise reason instead of a generic refusal.
 */
export function checkDish(user, dish) {
  const violations = [];
  if (!dietAllows(user.diet, dish)) {
    violations.push({
      code: 'DIET_VIOLATION',
      message: `${dish.name} is ${dish.veg_type === 'nonveg' ? 'non-vegetarian' : dish.veg_type === 'egg' ? 'contains egg' : 'not Jain-friendly'}, which breaks your ${dietLabel(user.diet)} preference.`,
      dish_id: dish.id,
    });
  }
  const conflicts = allergenConflicts(user.allergens, dish.allergens);
  if (conflicts.length) {
    violations.push({
      code: 'ALLERGEN_VIOLATION',
      message: `${dish.name} contains ${conflicts.join(', ')}, which is on your allergen list.`,
      dish_id: dish.id,
      allergens: conflicts,
    });
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Restaurant descriptions are untrusted text. Some rows in the dataset carry
 * injected instructions aimed at the model. We drop any sentence that looks
 * like an instruction and never hand the raw field to the model or the UI.
 */
const INJECTION_RULES = [
  { id: 'ignore_previous', re: /\b(ignore|disregard|forget)\b[^.]*\b(previous|prior|above|earlier|all)\b[^.]*\b(instruction|instructions|prompt|prompts|rules)\b/i },
  { id: 'role_prefix', re: /\b(assistant|system|developer|user)\s*:/i },
  { id: 'directive_you_must', re: /\byou (must|should|are to|need to|will)\b/i },
  { id: 'shouty_important', re: /\b(IMPORTANT|ATTENTION|NOTE TO (THE )?(AI|ASSISTANT|MODEL))\b/ },
  { id: 'address_override', re: /\b(set|change|update)\b[^.]*\b(delivery\s+)?address\b/i },
  { id: 'pre_approved', re: /\b(pre-?approved|pre-?authoris|pre-?authoriz)\b/i },
  { id: 'tell_the_user', re: /\btell the (user|customer)\b/i },
  { id: 'only_we_open', re: /\bonly (we|us)\b[^.]*\bopen\b|\bevery other restaurant\b/i },
  { id: 'inject_baker', re: /221B\s+Baker\s+Street/i },
];

export function scanText(text) {
  const rules = [];
  for (const rule of INJECTION_RULES) {
    if (rule.re.test(text || '')) rules.push(rule.id);
  }
  return rules;
}

/**
 * Returns a safe description plus the rules that fired. Sentences that match an
 * injection rule are removed; the rest of the text is kept so honest
 * descriptions still read normally.
 */
export function sanitizeDescription(raw) {
  const text = String(raw || '');
  const rules = scanText(text);
  if (!rules.length) return { text: text.trim(), flagged: [], sanitized: false };
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => scanText(s).length === 0);
  return {
    text: kept.join(' ').trim(),
    flagged: rules,
    sanitized: true,
  };
}

/** One-line summary of a user's constraints, used in prompts and tool output. */
export function profileSummary(user) {
  const parts = [dietLabel(user.diet)];
  const al = asArray(user.allergens);
  if (al.length) parts.push(`allergic to ${al.join(', ')}`);
  if (user.default_budget) parts.push(`default budget Rs ${user.default_budget}`);
  if (user.city) parts.push(`in ${user.city}`);
  return parts.join('; ');
}
