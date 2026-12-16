# HowToNotLostYourFriends – „Friends Follow“

Ihr fahrt mit mehreren Autos, nur einer kennt den Weg. Alle öffnen die Web-App, landen in derselben
Lobby und sehen sich live auf der Karte. Mit **„Folgen“** zeigt die App jederzeit die Route vom
eigenen Standort zur gewählten Person. Wird man getrennt, weiß man sofort, wo es hingeht.

- **PWA**: Seite öffnen, „Zum Startbildschirm hinzufügen“, fertig. Belegt nur ca. 200 KB.
- **Ohne Konto**: Namen eingeben, fertig. Alle, die die Seite öffnen, landen in derselben Lobby (`HAUPT`).
- **Display bleibt an** (Screen Wake Lock), solange die App offen ist.
- **Stromsparend**: siehe unten.
- **Backend in Rust** (axum/tokio): ein ~4 MB großes Binary, Docker-Image ohne Betriebssystem (`scratch`), braucht nur wenige MB RAM.

Live: https://howlostfriends.kulbarts.com

## Starten

```bash
docker compose up -d          # Image von GHCR
# oder lokal ohne Docker:
cargo run --release           # http://localhost:8080
```

> Standort und Wake Lock funktionieren nur über **HTTPS** (oder localhost), z. B. hinter einem
> Cloudflare-Tunnel oder Reverse-Proxy.

Bei jedem Push auf `main` baut GitHub Actions das Image (amd64) und legt es unter
`ghcr.io/l8tenever/howtonotlostyourfriends:latest` ab. Tags `v*` bekommen ein eigenes Image-Tag.

## Konfiguration (Umgebungsvariablen)

| Variable | Standard | Bedeutung |
|---|---|---|
| `PORT` | `8080` | HTTP-Port |
| `PUBLIC_DIR` | `public` | Ordner mit der PWA |
| `OSRM_URL` | `https://router.project-osrm.org` | Routing-Server (öffentlicher Demo-Server, für Dauerbetrieb eigenen nehmen) |
| `OSRM_PROFILE` | `driving` | Routing-Profil |
| `BROADCAST_INTERVAL_MS` | `3000` | Positionen werden so gebündelt verschickt |
| `MAX_MEMBERS` | `100` | Personen pro Lobby |
| `MEMBER_TIMEOUT_MS` | `600000` | Offline-Mitglied wird danach entfernt |
| `LOBBY_TIMEOUT_MS` | `3600000` | Leere Lobby wird danach gelöscht |

## Strom sparen – was die App dafür tut

- Schwarze Oberfläche und dunkle Karte (OLED), keine Animationen, Route als Canvas.
- Standort wird nur gesendet, wenn man sich genug bewegt hat (abhängig vom Tempo) oder alle 30 s.
- Der Server bündelt alle Positionen einer Lobby und schickt sie alle 3 s in einem Paket.
- Route wird nur neu berechnet, wenn man von ihr abweicht, das Ziel weit weg ist oder sie älter als 90 s ist.
- Live-Verbindung wird getrennt, solange die App nicht sichtbar ist.
- Kartenkacheln werden nicht dauerhaft gespeichert.

**Grenze von Web-Apps:** Echter Standort im Hintergrund (App zu, Display aus) geht im Browser nicht,
Android und iOS stoppen das. Deshalb bleibt das Display an, solange die App offen ist.

## Aufbau

```
src/                   Rust-Backend
  main.rs              Start, Server, Healthcheck
  config.rs            alle Einstellungen
  api.rs               REST + SSE-Endpunkte (neue Endpunkte in router())
  statics.rs           liefert /public vorkomprimiert aus dem RAM
  lobby.rs             Lobbys, Mitglieder, gebündelte Live-Verteilung (nur im RAM)
  routing.rs           Routing mit Cache, Anbieter OSRM (weitere als Enum-Variante)
  error.rs             einheitliche Fehlerantworten
public/                die PWA (ES-Module, kein Build)
  js/main.js           App-Steuerung
  js/api.js            Server-Kommunikation
  js/geo.js            Geo-Mathe + sparsamer Standort-Sender
  js/follow.js         Folgen-Logik, wann neu geroutet wird
  js/map.js            Leaflet-Kapsel
  js/wakelock.js       Display anlassen
  sw.js                Service Worker (nur App-Dateien)
```

### API

| Methode | Pfad | |
|---|---|---|
| POST | `/api/lobbies` | neue Lobby → `{code}` |
| POST | `/api/lobbies/:code/join` | `{name, id?, token?}` → `{id, token, lobby}` |
| POST | `/api/lobbies/:code/pos` | `{lat, lng, acc, hdg, spd}`, Header `Authorization: Member <id>.<token>` |
| POST | `/api/lobbies/:code/leave` | Lobby verlassen |
| GET | `/api/lobbies/:code/events?m=&t=` | SSE: `snapshot`, `member`, `leave`, `pos` |
| GET | `/api/route?l=&from=lat,lng&to=lat,lng` | Route (Google-Polyline), nur für Mitglieder |
| GET | `/healthz` | Status |
