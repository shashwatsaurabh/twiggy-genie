import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadDataset } from './data.js';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  diet TEXT NOT NULL DEFAULT 'veg',
  allergens TEXT NOT NULL DEFAULT '[]',
  city TEXT NOT NULL DEFAULT 'Bengaluru',
  address_line TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL,
  default_budget INTEGER NOT NULL DEFAULT 500,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'session'
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  cuisine TEXT NOT NULL,
  description TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  rating REAL NOT NULL,
  open_hours TEXT NOT NULL,
  is_open INTEGER NOT NULL,
  price_band INTEGER NOT NULL,
  avg_prep_minutes REAL NOT NULL DEFAULT 15,
  min_dish_price INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  name TEXT NOT NULL,
  veg_type TEXT NOT NULL,
  jain_friendly INTEGER NOT NULL,
  spice_level INTEGER NOT NULL,
  allergens TEXT NOT NULL DEFAULT '[]',
  price INTEGER NOT NULL,
  prep_minutes INTEGER NOT NULL,
  rating REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS carts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  restaurant_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_carts_open ON carts(user_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS cart_items (
  id TEXT PRIMARY KEY,
  cart_id TEXT NOT NULL REFERENCES carts(id),
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  qty INTEGER NOT NULL,
  unit_price INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  cart_hash TEXT NOT NULL,
  total INTEGER NOT NULL,
  requires_extra_ack INTEGER NOT NULL DEFAULT 0,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  status TEXT NOT NULL,
  subtotal INTEGER NOT NULL,
  delivery_fee INTEGER NOT NULL,
  taxes INTEGER NOT NULL,
  total INTEGER NOT NULL,
  address TEXT NOT NULL,
  eta_minutes INTEGER NOT NULL,
  confirmation_id TEXT,
  placed_at TEXT NOT NULL,
  status_updated_at TEXT NOT NULL,
  next_transition_at TEXT,
  cancel_reason TEXT,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at DESC);

CREATE TABLE IF NOT EXISTS order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  dish_id TEXT NOT NULL,
  name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  unit_price INTEGER NOT NULL,
  veg_type TEXT NOT NULL,
  allergens TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS order_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  status TEXT NOT NULL,
  at TEXT NOT NULL,
  note TEXT
);

CREATE TABLE IF NOT EXISTS injections (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL,
  rules TEXT NOT NULL,
  detected_at TEXT NOT NULL
);
`;

export function openDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  if (dbPath !== ':memory:') {
    try {
      db.exec('PRAGMA journal_mode = WAL');
    } catch {
      /* WAL is best-effort */
    }
  }
  db.exec(SCHEMA);
  return db;
}

/** Seed restaurants + dishes from the dataset. Idempotent. */
export function seed(db, dataDir = './data') {
  const count = db.prepare('SELECT COUNT(*) AS c FROM restaurants').get().c;
  if (count > 0) return { seeded: false, restaurants: count };
  const { restaurants, dishes } = loadDataset(dataDir);
  const now = new Date().toISOString();
  const insR = db.prepare(
    `INSERT INTO restaurants (id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band,avg_prep_minutes,min_dish_price)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insD = db.prepare(
    `INSERT INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  const stats = new Map();
  for (const d of dishes) {
    const s = stats.get(d.restaurant_id) || { prep: 0, n: 0, min: Infinity };
    s.prep += d.prep_minutes;
    s.n += 1;
    s.min = Math.min(s.min, d.price);
    stats.set(d.restaurant_id, s);
  }
  db.exec('BEGIN');
  try {
    for (const r of restaurants) {
      const s = stats.get(r.id) || { prep: 15, n: 1, min: 0 };
      insR.run(
        r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating,
        r.open_hours, r.is_open ? 1 : 0, r.price_band,
        Math.round((s.prep / Math.max(1, s.n)) * 10) / 10,
        s.min === Infinity ? 0 : s.min,
      );
    }
    for (const d of dishes) {
      insD.run(
        d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level,
        JSON.stringify(d.allergens || []), d.price, d.prep_minutes, d.rating,
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { seeded: true, restaurants: restaurants.length, dishes: dishes.length, at: now };
}
