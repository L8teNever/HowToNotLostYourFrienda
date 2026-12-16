# CLAUDE.md

Projekt: „Friends Follow“ – PWA, um Freunden im Auto zu folgen (Live-Standort in einer gemeinsamen Gruppe + Route zur Person).

## Regeln
- **Backend in Rust** (axum, tokio current_thread). Neue Crates nur, wenn wirklich nötig. Frontend ohne Build-Schritt und ohne npm. Image und App sollen winzig bleiben.
- **Akku vor Komfort**: keine Animationen, keine Polling-Schleifen, Netz nur wenn nötig. Neue Features daran messen.
- **Speicher**: App-Cache klein halten, keine Kartenkacheln dauerhaft speichern.
- Ändert sich eine Datei in `public/`, `VERSION` in `public/sw.js` hochzählen (sonst bekommen installierte PWAs das Update nicht). Neue JS-Dateien auch in `SHELL` eintragen. Bei Änderungen an JS/CSS zusätzlich das `?v=N` an den URLs (index.html, Imports, SHELL) gleich mit hochzählen, sonst liefert Cloudflare alte Kopien.
- Daten nur im RAM, nichts persistent (Datenschutz). Nach Server-Neustart treten Clients still neu bei.
- Texte in der UI auf Deutsch.
- Es gibt keine Lobbys/Codes: alle sind in genau einer Gruppe (`src/group.rs`). Kein Teilen-Knopf, kein Abmelden – nur „Verlassen“ (löscht Mitglied + Standort sofort).

## Erweitern
- Neuer Endpunkt: `src/api.rs` → `router()`.
- Neues Live-Event: in `src/group.rs` `g.emit("name", json)`, im Client in `api.events` registrieren.
- Neuer Routing-Anbieter: Variante in `Provider` (`src/routing.rs`), `ROUTING_PROVIDER` setzen.
- Andere Kartenbibliothek: nur `public/js/map.js` ersetzen (gleiche Schnittstelle).

## Prüfen
`cargo run --release`, dann http://localhost:8080. Frontend-Syntax: `node --check` (macht auch die CI).
Image baut GitHub Actions bei Push auf `main` → `ghcr.io/l8tenever/howtonotlostyourfriends`.

## Deploy (Simons Server)
- Stack `/opt/stacks/howlostfriends` (Code in `src/`), Port `10.7.0.1:8470`, Tunnel L8teHost → https://howlostfriends.kulbarts.com
- Update: `cd /opt/stacks/howlostfriends/src && git fetch && git reset --hard origin/main && cd .. && docker compose up -d --build`
