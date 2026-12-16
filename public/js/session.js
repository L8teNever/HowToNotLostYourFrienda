// Lokale Daten: Name und Zugang (damit man nach Neuladen wieder drin ist).
const KEY = 'ff:v2';
const load = () => {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
};
const save = (d) => localStorage.setItem(KEY, JSON.stringify(d));
// Alte Version (mit Lobbys): Namen übernehmen, Rest löschen.
try {
  const old = JSON.parse(localStorage.getItem('ff:v1'));
  if (old?.name && !load().name) save({ ...load(), name: old.name });
} catch { /* egal */ }
localStorage.removeItem('ff:v1');

export const session = {
  get name() { return load().name || ''; },
  set name(v) { const d = load(); d.name = v; save(d); },

  /** true nach „Verlassen“: dann nicht automatisch wieder beitreten. */
  get left() { return !!load().left; },
  set left(v) { const d = load(); if (v) d.left = true; else delete d.left; save(d); },

  /** Radius in Metern, in dem man noch als „zusammen“ gilt. */
  get radius() { return load().radius || 500; },
  set radius(v) { const d = load(); d.radius = v; save(d); },

  get auth() { return load().auth || null; },
  set auth(v) { const d = load(); if (v) d.auth = v; else delete d.auth; save(d); },
};
