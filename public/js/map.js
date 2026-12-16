// Karten-Ansicht (Leaflet). Kapselt alles Karten-Spezifische, damit man die Kartenbibliothek
// später austauschen kann, ohne den Rest anzufassen.
const L = window.L;

export function createMap(el, { onUserMove } = {}) {
  const map = L.map(el, {
    zoomControl: false,
    attributionControl: true,
    preferCanvas: true,      // Route als Canvas statt SVG = weniger DOM, weniger Arbeit
    fadeAnimation: false,    // keine Animationen = weniger GPU
    markerZoomAnimation: false,
    inertia: false,
  }).setView([51.1, 10.4], 6);

  // Dunkle Kacheln: auf OLED deutlich sparsamer als helle Karten.
  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    maxZoom: 19,
    subdomains: 'abcd',
    updateWhenIdle: true,    // erst nach dem Verschieben laden
    keepBuffer: 1,           // wenig Kacheln im Speicher
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OSM</a> © <a href="https://carto.com/attributions">CARTO</a>',
  }).addTo(map);

  // Hat der Nutzer selbst verschoben/gezoomt? Dann Kamera nicht mehr automatisch führen.
  let programmatic = false;
  // Nur echtes Ziehen/Zoomen zählt (Drehen des Handys löst auch Kartenbewegung aus).
  map.on('dragstart zoomstart', () => { if (!programmatic) onUserMove?.(); });
  const move = (fn) => { programmatic = true; fn(); programmatic = false; };

  const markers = new Map(); // id -> L.Marker
  let routeLine = null;

  const icon = (name, color, me) => L.divIcon({
    className: 'mk-wrap',
    iconSize: [20, 20],
    iconAnchor: [10, 10],
    html: `<div class="mk${me ? ' me' : ''}" style="background:${color};color:${color}"></div>` +
      `<div class="mk-label">${escapeHtml(name)}</div>`,
  });

  return {
    /** Marker setzen/aktualisieren. */
    setMarker(id, { lat, lng, name, color, me, stale }) {
      let m = markers.get(id);
      const key = `${name}|${color}|${me}`;
      if (!m) {
        m = L.marker([lat, lng], { icon: icon(name, color, me), keyboard: false, zIndexOffset: me ? 1000 : 0 }).addTo(map);
        m._key = key;
        markers.set(id, m);
      } else {
        m.setLatLng([lat, lng]);
        if (m._key !== key) { m.setIcon(icon(name, color, me)); m._key = key; }
      }
      m.getElement()?.classList.toggle('stale', !!stale);
    },
    removeMarker(id) {
      markers.get(id)?.remove();
      markers.delete(id);
    },
    setRoute(coords, color) {
      if (routeLine) routeLine.setLatLngs(coords).setStyle({ color });
      else routeLine = L.polyline(coords, { color, weight: 6, opacity: 0.85, interactive: false }).addTo(map);
    },
    clearRoute() {
      routeLine?.remove();
      routeLine = null;
    },
    /** Kamera auf Punkte ausrichten – ohne Animation. */
    fit(points) {
      if (!points.length) return;
      move(() => {
        if (points.length === 1) map.setView(points[0], Math.max(map.getZoom(), 15), { animate: false });
        else map.fitBounds(points, { paddingTopLeft: [40, 80], paddingBottomRight: [40, 280], maxZoom: 17, animate: false });
      });
    },
    center(p) {
      move(() => map.setView(p, Math.max(map.getZoom(), 15), { animate: false }));
    },
    invalidate() { map.invalidateSize(false); },
  };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
