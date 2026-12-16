# CLAUDE.md

Projekt: „Friends Follow“ – PWA, um Freunden im Auto zu folgen (Live-Standort in einer Lobby + Route zur Person).

## Regeln
- **Backend in Rust** (axum, tokio current_thread). Neue Crates nur, wenn wirklich nötig. Frontend ohne Build-Schritt und ohne npm. Image und App sollen winzig bleiben.
- **Akku vor Komfort**: keine Animationen, keine Polling-Schleifen, Netz nur wenn nötig. Neue Features daran messen.
- **Speicher**: App-Cache klein halten, keine Kartenkacheln dauerhaft speichern.
- Ändert sich eine Datei in `public/`, `VERSION` in `public/sw.js` hochzählen (sonst bekommen installierte PWAs das Update nicht). Neue JS-Dateien auch in `SHELL` eintragen. Bei Änderungen an JS/CSS zusätzlich das `?v=N` an den URLs (index.html, Imports, SHELL) gleich mit hochzählen, sonst liefert Cloudflare alte Kopien.
- Daten nur im RAM, nichts persistent (Datenschutz). Lobbys mit gültigem Code werden beim Beitreten neu angelegt (Server-Neustart).
- Texte in der UI auf Deutsch.
- Alle Nutzer landen in einer festen Lobby (`LOBBY` in `public/js/main.js`). Das Backend kann weiterhin mehrere Lobbys.

## Erweitern
- Neuer Endpunkt: `src/api.rs` → `router()`.
- Neues Live-Event: in `src/lobby.rs` `lobby.emit("name", json)`, im Client in `api.events` registrieren.
- Neuer Routing-Anbieter: Variante in `Provider` (`src/routing.rs`), `ROUTING_PROVIDER` setzen.
- Andere Kartenbibliothek: nur `public/js/map.js` ersetzen (gleiche Schnittstelle).

## Prüfen
`cargo run --release`, dann http://localhost:8080. Frontend-Syntax: `node --check` (macht auch die CI).
Image baut GitHub Actions bei Push auf `main` → `ghcr.io/l8tenever/howtonotlostyourfriends`.

## Deploy (Simons Server)
- Stack `/opt/stacks/howlostfriends` (Code in `src/`), Port `10.7.0.1:8470`, Tunnel L8teHost → https://howlostfriends.kulbarts.com
- Update: `cd /opt/stacks/howlostfriends/src && git fetch && git reset --hard origin/main && cd .. && docker compose up -d --build`
