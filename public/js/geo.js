// Geo-Helfer und der stromsparende Standort-Sender.

const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;

/** Entfernung in Metern. */
export function distance(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Richtung von a nach b in Grad (0 = Norden). */
export function bearing(a, b) {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * Kürzeste Entfernung von p zur Linie (Array [lat,lng]) und Index des nächsten Segments.
 * Flache Näherung – für ein paar hundert Meter völlig ausreichend.
 */
export function nearestOnLine(p, line) {
  const kx = Math.cos(rad(p.lat)) * 111320;
  const ky = 110540;
  let best = Infinity, idx = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const ax = (line[i][1] - p.lng) * kx, ay = (line[i][0] - p.lat) * ky;
    const bx = (line[i + 1][1] - p.lng) * kx, by = (line[i + 1][0] - p.lat) * ky;
    const dx = bx - ax, dy = by - ay;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best) { best = d; idx = i; }
  }
  return { dist: best, idx };
}

/** Restlänge der Linie ab Segment idx (Meter). */
export function lengthFrom(line, idx, from) {
  let sum = from ? distance(from, { lat: line[idx + 1]?.[0] ?? line[idx][0], lng: line[idx + 1]?.[1] ?? line[idx][1] }) : 0;
  for (let i = idx + 1; i < line.length - 1; i++) {
    sum += distance({ lat: line[i][0], lng: line[i][1] }, { lat: line[i + 1][0], lng: line[i + 1][1] });
  }
  return sum;
}

/**
 * Beobachtet den eigenen Standort und meldet ihn nur, wenn es sich lohnt:
 *  - nach genug Bewegung (abhängig vom Tempo) oder
 *  - spätestens alle `heartbeatMs` als Lebenszeichen.
 * So wird das Funkmodul selten geweckt, während die Karte lokal trotzdem flüssig bleibt.
 */
export function startTracking({ onLocal, onSend, onError, heartbeatMs = 30_000 }) {
  if (!('geolocation' in navigator)) {
    onError?.(new Error('Dein Browser kann keinen Standort liefern.'));
    return () => {};
  }
  let last = null; // zuletzt gesendet
  let lastFix = null;
  let spdRef = null; // Bezugspunkt für selbst berechnetes Tempo
  let estSpd = null;

  const shouldSend = (p) => {
    if (!last) return true;
    const dt = p.t - last.t;
    if (dt >= heartbeatMs) return true;
    if (dt < 3000) return false;
    // Tempo hat sich deutlich geändert (> ~15 km/h, z. B. Anhalten): sofort melden,
    // sonst sehen die anderen ein veraltetes Tempo
    if (Math.abs((p.spd || 0) - (last.spd || 0)) > 4) return true;
    if (dt < 5000) return false;
    // Schnell = größere Abstände reichen (ca. alle 5 s Fahrt), langsam = mind. 30 m
    const minMove = Math.max(30, (p.spd || 0) * 5);
    return distance(last, p) >= minMove;
  };

  const id = navigator.geolocation.watchPosition(
    (g) => {
      const c = g.coords;
      const p = {
        lat: c.latitude, lng: c.longitude, acc: c.accuracy,
        hdg: Number.isFinite(c.heading) ? c.heading : null,
        spd: Number.isFinite(c.speed) ? c.speed : null,
        t: Date.now(),
      };
      // Kurs selbst berechnen, falls das Gerät keinen liefert
      if (p.hdg === null && lastFix && distance(lastFix, p) > 10) p.hdg = bearing(lastFix, p);
      // Tempo selbst berechnen, falls das Gerät keins liefert (nur bei brauchbarer Genauigkeit)
      // Über mind. 3 s gemessen und Bewegung kleiner als die Ungenauigkeit = steht (gegen GPS-Zittern)
      if (p.spd === null && p.acc < 50) {
        if (!spdRef) spdRef = p;
        const dt = (p.t - spdRef.t) / 1000;
        if (dt >= 3) {
          const d = distance(spdRef, p);
          estSpd = d < Math.max(p.acc, 10) ? 0 : Math.min(d / dt, 70);
          spdRef = p;
        }
        p.spd = estSpd;
      }
      lastFix = p;
      onLocal?.(p);
      if (shouldSend(p)) { last = p; onSend?.(p); }
    },
    (err) => onError?.(err),
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 30_000 },
  );

  // Lebenszeichen, falls das Gerät steht und keine neuen Fixes kommen
  const hb = setInterval(() => {
    if (lastFix && (!last || Date.now() - last.t >= heartbeatMs)) {
      last = { ...lastFix, t: Date.now() };
      onSend?.(last);
    }
  }, heartbeatMs);

  return () => { navigator.geolocation.clearWatch(id); clearInterval(hb); };
}
