#!/usr/bin/env node
import { loadConfig } from '../src/config.js';
import { openDb, seed } from '../src/db.js';

const config = loadConfig();
const db = openDb(config.dbPath);
const result = seed(db, config.dataDir);
console.log(result.seeded ? `Seeded ${result.restaurants} restaurants and ${result.dishes} dishes into ${config.dbPath}` : `Already seeded (${result.restaurants} restaurants) at ${config.dbPath}`);
db.close();
