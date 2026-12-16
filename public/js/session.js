// Lokale Daten: Name und Zugang pro Lobby (damit man nach Neuladen wieder drin ist).
const KEY = 'ff:v1';
const load = () => {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
};
const save = (d) => localStorage.setItem(KEY, JSON.stringify(d));

export const session = {
  get name() { return load().name || ''; },
  set name(v) { const d = load(); d.name = v; save(d); },

  auth(code) { return load().lobbies?.[code] || null; },
  setAuth(code, auth) {
    const d = load();
    // Nur die letzten paar Lobbys behalten – kaum Speicher
    const lobbies = Object.entries(d.lobbies || {}).filter(([c]) => c !== code).slice(-4);
    d.lobbies = Object.fromEntries([...lobbies, [code, auth]]);
    save(d);
  },
  clearAuth(code) {
    const d = load();
    if (d.lobbies) delete d.lobbies[code];
    save(d);
  },
};
