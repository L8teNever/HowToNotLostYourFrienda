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

  // OpenStreetMap-Kacheln: frei und ohne API-Schlüssel (CARTO verlangt inzwischen einen).
  // Per CSS-Filter dunkel gemacht (.leaflet-tile-pane in app.css), auf OLED sparsamer als hell.
  // Bewusst ohne Retina-Variante: die wäre etwa 3x so groß.
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    updateWhenZooming: false, // nicht für jede Zwischenstufe Kacheln laden
    updateWhenIdle: true,    // erst nach dem Verschieben laden
    keepBuffer: 1,           // wenig Kacheln im Speicher
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);

  // Hat der Nutzer selbst verschoben/gezoomt? Dann Kamera nicht mehr automatisch führen.
  let programmatic = false;
  // Nur echtes Ziehen/Zoomen zählt (Drehen des Handys löst auch Kartenbewegung aus).
  map.on('dragstart zoomstart', () => { if (!programmatic) onUserMove?.(); });
  const move = (fn) => { programmatic = true; fn(); programmatic = false; };

  const markers = new Map(); // id -> L.Marker
  let routeLine = null;
  let radiusCircle = null;

  const icon = (name, color, me) => L.divIcon({
    className: 'mk-wrap',
    iconSize: [20, 20],
    iconAnchor: [10, 10],
    html: `<div class="mk${me ? ' me' : ''}" style="background:${color};color:${color}"></div>` +
      `<div class="mk-label"></div>`,
  });

  return {
    /** Marker setzen/aktualisieren. info = Zusatz im Label, z. B. Tempo. */
    setMarker(id, { lat, lng, name, color, me, stale, info }) {
      let m = markers.get(id);
      const key = `${name}|${color}|${me}`;
      if (!m) {
        m = L.marker([lat, lng], { icon: icon(name, color, me), keyboard: false, zIndexOffset: me ? 1000 : 0 }).addTo(map);
        m._key = key;
        markers.set(id, m);
      } else {
        m.setLatLng([lat, lng]);
        if (m._key !== key) { m.setIcon(icon(name, color, me)); m._key = key; m._label = null; }
      }
      const el = m.getElement();
      if (el) {
        el.classList.toggle('stale', !!stale);
        // Nur den Text ändern statt das Icon neu zu bauen (weniger DOM-Arbeit)
        const label = info ? `${name} · ${info}` : name;
        if (m._label !== label) { el.querySelector('.mk-label').textContent = label; m._label = label; }
      }
    },
    removeMarker(id) {
      markers.get(id)?.remove();
      markers.delete(id);
    },
    setRoute(coords, color) {
      if (routeLine) routeLine.setLatLngs(coords).setStyle({ color });
      else routeLine = L.polyline(coords, { color, weight: 6, opacity: 0.85, interactive: false }).addTo(map);
    },
    /** Radius um die verfolgte Person (dünner Kreis, kein Füllen = kaum Zeichenarbeit). */
    setRadius(p, r, color) {
      if (radiusCircle) radiusCircle.setLatLng(p).setRadius(r).setStyle({ color });
      else radiusCircle = L.circle(p, { radius: r, color, weight: 2, opacity: 0.7, dashArray: '6 8', fill: true, fillOpacity: 0.05, interactive: false }).addTo(map);
    },
    clearRadius() {
      radiusCircle?.remove();
      radiusCircle = null;
    },
    clearRoute() {
      routeLine?.remove();
      routeLine = null;
    },
    /**
     * Kamera auf Punkte ausrichten – ohne Animation.
     * Ohne force nur, wenn ein Punkt aus dem Bild läuft oder deutlich näher gezoomt werden kann.
     * Jede Kamerabewegung lädt neue Kacheln, darum so selten wie möglich.
     * pad = { top, bottom } in Pixeln: was oben/unten von Leiste und Karten verdeckt ist.
     */
    fit(points, force, pad = {}, maxZoom = 17) {
      if (!points.length) return;
      const top = (pad.top ?? 80) + 16, bottom = (pad.bottom ?? 280) + 16;
      // Bleibt zu wenig sichtbare Fläche (Querformat), Abstände kleiner machen
      const h = map.getSize().y;
      const k = top + bottom > h - 120 ? Math.max(0, (h - 120) / (top + bottom)) : 1;
      const tl = L.point(32, top * k), br = L.point(32, bottom * k);
      if (!force) {
        const view = L.latLngBounds(map.containerPointToLatLng(tl), map.containerPointToLatLng(map.getSize().subtract(br)));
        const allIn = points.every((p) => view.contains(p));
        const want = points.length > 1 ? Math.min(maxZoom, map.getBoundsZoom(L.latLngBounds(points), false, tl.add(br))) : 15;
        if (allIn && map.getZoom() >= want - 1 && map.getZoom() <= want + 1) return;
      }
      move(() => {
        if (points.length === 1) map.setView(points[0], Math.max(map.getZoom(), 15), { animate: false });
        else map.fitBounds(points, { paddingTopLeft: tl, paddingBottomRight: br, maxZoom, animate: false });
      });
    },
    center(p, force) {
      // Nur nachziehen, wenn man sich dem Rand nähert
      if (!force && map.getBounds().pad(-0.3).contains(p)) return;
      move(() => map.setView(p, Math.max(map.getZoom(), 15), { animate: false }));
    },
    invalidate() { map.invalidateSize(false); },
  };
}
