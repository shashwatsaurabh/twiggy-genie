import fs from 'node:fs';
import path from 'node:path';

/** City centres used to place a user's address when only a city is given. */
export const CITY_CENTRES = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

export const CITIES = Object.keys(CITY_CENTRES);

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];

export function cityCentre(city) {
  const key = Object.keys(CITY_CENTRES).find((c) => c.toLowerCase() === String(city || '').toLowerCase());
  return key ? { city: key, ...CITY_CENTRES[key] } : null;
}

const R = 6371;
const toRad = (d) => (d * Math.PI) / 180;

/** Great-circle distance in km. */
export function haversineKm(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/**
 * Travel time in minutes for a distance, at a flat urban speed with a pickup
 * buffer. Deliberately simple and deterministic: ETA = prep + travel.
 */
export function travelMinutes(km, speedKmph = 18, pickupBufferMin = 5) {
  return Math.max(2, Math.ceil((km / speedKmph) * 60) + pickupBufferMin);
}

export function loadDataset(dataDir = './data') {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8'));
  const restaurants = read('restaurants.json');
  const dishes = read('dishes.json');
  let intents = [];
  try {
    intents = read('intents.json');
  } catch {
    intents = [];
  }
  return { restaurants, dishes, intents };
}
