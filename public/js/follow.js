// "Folgen": berechnet die Route vom eigenen Standort zur gewählten Person und hält sie aktuell.
// Neu berechnet wird nur, wenn es nötig ist – das spart Daten, Server und Akku.
// Dazu: das nächste Abbiege-Manöver und wie weit es noch weg ist.
import { distance, nearestOnLine } from './geo.js?v=12';
import { decodePolyline } from './polyline.js?v=12';

const MIN_INTERVAL = 10_000;    // nie öfter als alle 10 s
const MAX_AGE = 120_000;        // spätestens nach 2 min neu
const OFF_ROUTE_M = 60;         // so weit neben der Route -> neu berechnen
const TARGET_MOVED_M = 150;     // Ziel so weit vom Routenende weg -> neu berechnen
const PASSED_M = 15;            // so weit hinter dem Abbiegepunkt gilt er als erledigt
const AFTER_M = 120;            // so viel Strecke nach der Abbiegung soll man sehen

export function createFollower({ fetchRoute, onRoute, onInfo }) {
  let targetId = null;
  let route = null;       // { coords, cum, steps, distance, duration, t, to }
  let busy = false;
  let lastTry = 0;
  let together = false;

  /** opts.together: nah genug beieinander -> keine Route nötig (spart Daten und Akku). */
  async function evaluate(me, target, opts = {}) {
    if (!targetId || !me || !target) return;
    together = !!opts.together;
    if (together) {
      route = null;
      lastTry = 0; // fällt man raus, sofort eine Route holen
      onInfo({ direct: distance(me, target), together: true });
      return;
    }
    const now = Date.now();
    let reason = null;
    if (!route) reason = 'neu';
    else if (now - route.t > MAX_AGE) reason = 'alt';
    else if (distance(route.to, target) > TARGET_MOVED_M) reason = 'ziel';
    else if (nearestOnLine(me, route.coords).dist > OFF_ROUTE_M) reason = 'abseits';

    if (reason && !busy && now - lastTry >= MIN_INTERVAL) {
      busy = true;
      lastTry = now;
      const forId = targetId;
      try {
        const r = await fetchRoute(me, target);
        if (forId !== targetId || together) return; // inzwischen jemand anderem gefolgt oder wieder zusammen
        route = prepare(r, target);
        onRoute(route, reason);
      } catch {
        if (forId === targetId) onInfo({ error: true, direct: distance(me, target) });
        return;
      } finally {
        busy = false;
      }
    }
    if (!targetId || together) return;
    if (route) onInfo(progress(route, me, target));
    else onInfo({ direct: distance(me, target) });
  }

  return {
    get targetId() { return targetId; },
    start(id) { targetId = id; route = null; lastTry = 0; },
    stop() { targetId = null; route = null; },
    evaluate,
  };
}

/** Route aufbereiten: Strecke bis zu jedem Punkt aufsummieren, Manöver auf die Linie legen. */
export function prepare(r, target) {
  const coords = decodePolyline(r.polyline);
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum[i] = cum[i - 1] + dist2(coords[i - 1], coords[i]);
  const steps = [];
  let from = 0; // Manöver kommen in Reihenfolge; Suche ab dem vorigen (wichtig bei Schleifen)
  for (const s of r.steps || []) {
    if (!isManeuver(s) || coords.length < 2) continue;
    const at = along(coords, cum, { lat: s.lat, lng: s.lng }, from);
    from = at.idx;
    steps.push({ ...s, along: at.along, idx: at.idx });
  }
  return { coords, cum, steps, distance: r.distance, duration: r.duration, t: Date.now(), to: { ...target } };
}

/** Stand auf der Route: Restweg, Ankunft, nächstes Manöver. */
export function progress(route, me, target) {
  const { coords, cum, steps } = route;
  const total = cum[cum.length - 1] || 0;
  const pos = coords.length > 1 ? along(coords, cum, me, 0) : { along: 0, idx: 0 };
  const remaining = Math.max(0, total - pos.along);
  const ratio = total ? remaining / total : 1;
  const info = { remaining, eta: route.duration * Math.min(1, ratio), direct: distance(me, target) };
  const s = steps.find((x) => x.along > pos.along - PASSED_M);
  if (s) {
    // Punkte kurz nach der Abbiegung, damit man sieht, wohin es geht
    const after = [];
    for (let i = s.idx + 1; i < coords.length && cum[i] <= s.along + AFTER_M; i++) after.push(coords[i]);
    if (s.idx + 1 < coords.length && !after.length) after.push(coords[s.idx + 1]);
    info.next = {
      key: `${s.lat},${s.lng},${s.t}`,
      dist: Math.max(0, s.along - pos.along),
      text: instruction(s),
      road: s.t === 'arrive' ? '' : s.n || '',
      angle: angleOf(s),
      at: [s.lat, s.lng],
      after: after.length ? after[after.length - 1] : null,
    };
  }
  return info;
}

function along(coords, cum, p, from) {
  const part = coords.slice(from);
  const n = nearestOnLine(p, part);
  const idx = from + n.idx;
  const a = coords[idx], b = coords[idx + 1] || a;
  const seg = dist2(a, b);
  const toA = dist2(a, [p.lat, p.lng]);
  return { idx, along: cum[idx] + Math.min(seg, Math.sqrt(Math.max(0, toA * toA - n.dist * n.dist))) };
}

const dist2 = (a, b) => distance({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] });

const STRAIGHT = new Set([undefined, null, '', 'straight']);
/** Nur echte Entscheidungen anzeigen, nicht „Straße heißt jetzt anders“. */
function isManeuver(s) {
  if (s.t === 'depart' || s.t === 'notification' || s.t === 'exit roundabout' || s.t === 'exit rotary') return false;
  if ((s.t === 'new name' || s.t === 'continue' || s.t === 'use lane') && STRAIGHT.has(s.m)) return false;
  return true;
}

const DIR = {
  left: 'links', right: 'rechts', 'slight left': 'leicht links', 'slight right': 'leicht rechts',
  'sharp left': 'scharf links', 'sharp right': 'scharf rechts', straight: 'geradeaus',
};
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** Deutscher Hinweis zum Manöver. */
export function instruction(s) {
  const d = DIR[s.m];
  const side = s.m?.includes('left') ? 'links' : s.m?.includes('right') ? 'rechts' : '';
  if (s.m === 'uturn') return 'Wenden';
  switch (s.t) {
    case 'arrive': return 'Ziel erreicht';
    case 'roundabout': case 'rotary':
      return s.x ? `Im Kreisverkehr ${s.x}. Ausfahrt` : 'In den Kreisverkehr';
    case 'roundabout turn': return d ? `Im Kreisverkehr ${d}` : 'Durch den Kreisverkehr';
    case 'fork': return side ? `An der Gabelung ${side} halten` : 'An der Gabelung weiter';
    case 'merge': return side ? `${cap(side)} einfädeln` : 'Einfädeln';
    case 'on ramp': return side ? `Auffahrt ${side} nehmen` : 'Auffahrt nehmen';
    case 'off ramp': return side ? `Ausfahrt ${side} nehmen` : 'Ausfahrt nehmen';
    case 'continue': return d ? `${cap(d)} weiter` : 'Geradeaus weiter';
    case 'end of road': return d ? `Am Straßenende ${d} abbiegen` : 'Am Straßenende abbiegen';
    default:
      if (!d || s.m === 'straight') return 'Geradeaus weiter';
      return `${cap(d)} abbiegen`;
  }
}

/** Pfeilwinkel in Grad (0 = geradeaus, positiv = rechts). null = kein Abbiegepfeil. */
export function angleOf(s) {
  if (s.t === 'arrive') return null;
  const m = s.m || 'straight';
  const base = m === 'uturn' ? 180 : m.startsWith('slight') ? 45 : m.startsWith('sharp') ? 135 : m === 'straight' ? 0 : 90;
  return m.includes('left') ? -base : base;
}
