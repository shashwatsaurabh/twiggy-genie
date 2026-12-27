import { createAuth } from './auth.js';

export const DEMO_USERS = [
  { email: 'demo.veg@twiggy.test', password: 'twiggy123', name: 'Demo Veg', diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', default_budget: 500, address_line: 'Indiranagar, Bengaluru' },
  { email: 'demo.nonveg@twiggy.test', password: 'twiggy123', name: 'Demo Nonveg', diet: 'nonveg', allergens: [], city: 'Mumbai', default_budget: 800, address_line: 'Bandra West, Mumbai' },
  { email: 'demo.jain@twiggy.test', password: 'twiggy123', name: 'Demo Jain', diet: 'jain', allergens: ['gluten'], city: 'Delhi', default_budget: 600, address_line: 'Saket, Delhi' },
];

/** Idempotent: creates the three reviewer logins listed in the README. */
export async function ensureDemoUsers(db, config) {
  const auth = createAuth(db, config);
  const created = [];
  for (const demo of DEMO_USERS) {
    if (auth.byEmail.get(demo.email)) continue;
    await auth.createUser(demo);
    created.push(demo.email);
  }
  return created;
}
