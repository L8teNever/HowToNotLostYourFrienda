// Lokale Daten: Name und Zugang (damit man nach Neuladen wieder drin ist).
const KEY = 'ff:v2';
const load = () => {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
};
const save = (d) => localStorage.setItem(KEY, JSON.stringify(d));
localStorage.removeItem('ff:v1'); // alte Version mit Lobbys aufräumen

export const session = {
  get name() { return load().name || ''; },
  set name(v) { const d = load(); d.name = v; save(d); },

  get auth() { return load().auth || null; },
  set auth(v) { const d = load(); if (v) d.auth = v; else delete d.auth; save(d); },
};
