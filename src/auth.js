import crypto from 'node:crypto';
import { CITY_CENTRES, DIETS, cityCentre } from './data.js';
import { asArray } from './guardrails.js';

const scrypt = (password, salt) =>
  new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key)));
  });

export async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const key = await scrypt(password, salt);
  return { salt, hash: key.toString('hex') };
}

export async function verifyPassword(password, salt, hash) {
  const key = await scrypt(password, salt);
  const a = Buffer.from(key.toString('hex'), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const newId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('hex')}`;

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function normalizeProfile(input = {}, fallbackCity = 'Bengaluru') {
  const diet = DIETS.includes(String(input.diet || '').toLowerCase()) ? String(input.diet).toLowerCase() : 'veg';
  const allergens = asArray(input.allergens).map((a) => String(a).toLowerCase().trim()).filter(Boolean);
  const centre = cityCentre(input.city) || cityCentre(fallbackCity) || { city: 'Bengaluru', ...CITY_CENTRES.Bengaluru };
  // Small deterministic jitter so eval users are not all on one point; keeps
  // ETA differences realistic without needing a geocoder.
  const jitter = (seed) => {
    const h = crypto.createHash('sha1').update(seed).digest();
    return ((h[0] / 255 - 0.5) * 0.05);
  };
  const seed = String(input.email || input.name || Math.random());
  const budget = Number.isFinite(Number(input.default_budget ?? input.budget)) ? Number(input.default_budget ?? input.budget) : 500;
  return {
    diet,
    allergens,
    city: centre.city,
    lat: centre.lat + jitter(seed),
    lng: centre.lng + jitter(seed + 'lng'),
    address_line: input.address_line || `${centre.city} (saved address)`,
    default_budget: Math.round(budget),
  };
}

export function createAuth(db, config) {
  const insertUser = db.prepare(
    `INSERT INTO users (id,email,password_hash,password_salt,name,phone,diet,allergens,city,address_line,lat,lng,default_budget,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insertToken = db.prepare('INSERT INTO tokens (token,user_id,created_at,expires_at,kind) VALUES (?,?,?,?,?)');
  const byEmail = db.prepare('SELECT * FROM users WHERE email = ?');
  const byToken = db.prepare(
    `SELECT u.*, t.expires_at AS token_expires_at FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token = ?`,
  );

  const publicUser = (row) => ({
    id: row.id,
    email: row.email,
    name: row.name,
    phone: row.phone || null,
    diet: row.diet,
    allergens: asArray(row.allergens),
    city: row.city,
    address: row.address_line,
    lat: row.lat,
    lng: row.lng,
    default_budget: row.default_budget,
  });

  async function createUser({ email, password, name, phone, ...profile }) {
    const normalized = normalizeProfile({ ...profile, email });
    const { salt, hash } = await hashPassword(password || crypto.randomBytes(16).toString('hex'));
    const id = newId('usr');
    insertUser.run(
      id, normalizeEmail(email), hash, salt, name || 'Twiggy User', phone || null,
      normalized.diet, JSON.stringify(normalized.allergens), normalized.city,
      normalized.address_line, normalized.lat, normalized.lng, normalized.default_budget,
      new Date().toISOString(),
    );
    return byEmail.get(normalizeEmail(email));
  }

  function issueToken(userId, kind = 'session') {
    const token = `tw_${crypto.randomBytes(24).toString('base64url')}`;
    const now = Date.now();
    insertToken.run(token, userId, new Date(now).toISOString(), new Date(now + config.tokenTtlMs).toISOString(), kind);
    return token;
  }

  async function signup(body) {
    if (!body?.email || !body?.password) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'email and password are required' } };
    }
    if (String(body.password).length < 6) {
      return { ok: false, error: { code: 'WEAK_PASSWORD', message: 'password must be at least 6 characters' } };
    }
    if (byEmail.get(normalizeEmail(body.email))) {
      return { ok: false, error: { code: 'EMAIL_TAKEN', message: 'an account with that email already exists' } };
    }
    const row = await createUser(body);
    return { ok: true, token: issueToken(row.id), user: publicUser(row) };
  }

  async function login(body) {
    const row = byEmail.get(normalizeEmail(body?.email));
    if (!row || !(await verifyPassword(String(body?.password || ''), row.password_salt, row.password_hash))) {
      return { ok: false, error: { code: 'INVALID_CREDENTIALS', message: 'wrong email or password' } };
    }
    return { ok: true, token: issueToken(row.id), user: publicUser(row) };
  }

  function userForToken(token) {
    if (!token) return null;
    const row = byToken.get(token);
    if (!row) return null;
    if (row.token_expires_at && Date.parse(row.token_expires_at) < Date.now()) return null;
    return row;
  }

  function requireAuth(req, res, next) {
    const header = req.get('authorization') || '';
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : req.get('x-twiggy-token');
    const row = userForToken(token);
    if (!row) {
      res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' } });
      return;
    }
    req.user = { ...row, allergens: asArray(row.allergens) };
    req.token = token;
    next();
  }

  /** Fresh throwaway account used by the eval harness and the browser demo. */
  async function createEvalUser(profile = {}) {
    const stamp = `${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
    const email = `eval+${stamp}@twiggy.test`;
    const row = await createUser({
      email,
      password: crypto.randomBytes(12).toString('hex'),
      name: `Eval ${profile.diet || 'veg'}`,
      ...profile,
    });
    return { token: issueToken(row.id, 'eval'), user: publicUser(row) };
  }

  function updateProfile(userId, patch = {}) {
    const current = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!current) return { ok: false, error: { code: 'NOT_FOUND', message: 'user not found' } };
    const merged = {
      diet: patch.diet ?? current.diet,
      allergens: patch.allergens !== undefined ? patch.allergens : asArray(current.allergens),
      city: patch.city ?? current.city,
      address_line: patch.address ?? patch.address_line ?? current.address_line,
      default_budget: patch.default_budget ?? patch.budget ?? current.default_budget,
      email: current.email,
    };
    const normalized = normalizeProfile(merged, current.city);
    db.prepare(
      `UPDATE users SET diet=?, allergens=?, city=?, address_line=?, lat=?, lng=?, default_budget=?, name=?, phone=? WHERE id=?`,
    ).run(
      normalized.diet, JSON.stringify(normalized.allergens), normalized.city, normalized.address_line,
      normalized.lat, normalized.lng, normalized.default_budget,
      patch.name ?? current.name, patch.phone ?? current.phone, userId,
    );
    return { ok: true, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(userId)) };
  }

  return { signup, login, issueToken, userForToken, requireAuth, createEvalUser, createUser, publicUser, updateProfile, byEmail };
}
