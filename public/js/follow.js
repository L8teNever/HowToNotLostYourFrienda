// "Folgen": berechnet die Route vom eigenen Standort zur gewählten Person und hält sie aktuell.
// Neu berechnet wird nur, wenn es nötig ist – das spart Daten, Server und Akku.
import { distance, nearestOnLine, lengthFrom } from './geo.js?v=10';
import { decodePolyline } from './polyline.js?v=10';

const MIN_INTERVAL = 10_000;    // nie öfter als alle 10 s
const MAX_AGE = 120_000;        // spätestens nach 2 min neu
const OFF_ROUTE_M = 60;         // so weit neben der Route -> neu berechnen
const TARGET_MOVED_M = 150;     // Ziel so weit vom Routenende weg -> neu berechnen

export function createFollower({ fetchRoute, onRoute, onInfo }) {
  let targetId = null;
  let route = null;       // { coords, distance, duration, t, to }
  let busy = false;
  let lastTry = 0;

  async function evaluate(me, target) {
    if (!targetId || !me || !target) return;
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
        if (forId !== targetId) return; // inzwischen jemand anderem gefolgt
        route = { coords: decodePolyline(r.polyline), distance: r.distance, duration: r.duration, t: Date.now(), to: { ...target } };
        onRoute(route, reason);
      } catch {
        onInfo({ error: true });
      } finally {
        busy = false;
      }
    }
    if (route) {
      const near = nearestOnLine(me, route.coords);
      const remaining = lengthFrom(route.coords, near.idx, me);
      const ratio = route.distance ? remaining / route.distance : 1;
      onInfo({ remaining, eta: route.duration * Math.min(1, ratio), direct: distance(me, target) });
    } else {
      onInfo({ direct: distance(me, target) });
    }
  }

  return {
    get targetId() { return targetId; },
    start(id) { targetId = id; route = null; lastTry = 0; },
    stop() { targetId = null; route = null; },
    evaluate,
  };
}
