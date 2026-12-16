// App-Steuerung: verbindet Server, Standort, Karte und Oberfläche.
import { api } from './api.js?v=12';
import { session } from './session.js?v=12';
import { wakeLock } from './wakelock.js?v=12';
import { startTracking, distance, bearing } from './geo.js?v=12';
import { createMap } from './map.js?v=12';
import { createFollower } from './follow.js?v=12';

const $ = (id) => document.getElementById(id);
const STALE_MS = 2 * 60_000;
const CAMERA_EVERY_MS = 5000;
const SPEED_FRESH_MS = 45_000;
const TURN_VIEW_M = 1500;
const RADII = [200, 500, 1000, 2000]; // wählbarer Radius für „zusammen“  // ab dieser Nähe zeigt die Kamera die nächste Abbiegung

const state = {
  auth: null,           // { id, token }
  members: new Map(),   // id -> { id, name, color, pos, online }
  myPos: null,          // eigener Standort, lokal (frischer als der Server-Stand)
  autoCamera: true,
  lastCamera: 0,
  es: null,
  stopTracking: null,
  map: null,
  follower: null,
  next: null,           // nächstes Manöver beim Folgen
  together: null,       // true = innerhalb des Radius, false = zu weit weg, null = unbekannt
  sheetCollapsed: false,
};

// ---------- Start ----------

boot();

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

  $('name').value = session.name;

  // Name schon auf dem Gerät gespeichert? Dann direkt wieder rein – als dieselbe Person
  // (gleiche id, der Server erkennt sie auch nach einem Neustart wieder).
  if (session.name && !session.left) {
    try {
      await join(session.name);
      return;
    } catch (err) {
      $('join-error').textContent = err.message || 'Keine Verbindung';
      $('join-error').hidden = false;
    }
  }

  showJoin();
  $('join-form').addEventListener('submit', onJoinSubmit);
}

function showJoin() {
  $('join').hidden = false;
  $('main').hidden = true;
  if (!session.name) $('name').focus();
}

async function onJoinSubmit(e) {
  e.preventDefault();
  const name = $('name').value.trim();
  if (!name) return;
  const btn = e.submitter || e.target.querySelector('button');
  btn.disabled = true;
  $('join-error').hidden = true;
  try {
    session.name = name;
    session.left = false;
    await join(name);
  } catch (err) {
    $('join-error').textContent = err.message || 'Verbindung fehlgeschlagen';
    $('join-error').hidden = false;
  } finally {
    btn.disabled = false;
  }
}

/** Der Gruppe beitreten (mit gespeichertem Zugang: wieder einsteigen). */
async function join(name) {
  const prev = session.auth || {};
  const res = await api.join({ name, id: prev.id, token: prev.token });
  state.auth = { id: res.id, token: res.token };
  session.auth = state.auth;
  applySnapshot(res.group);
  enterMain();
  renderPeople();
  refreshMarkers();
}

/** Nach Verlust der Mitgliedschaft (z. B. Server-Neustart) still neu beitreten. */
let rejoining = false;
async function rejoin() {
  if (rejoining) return;
  rejoining = true;
  try {
    state.es?.close();
    state.es = null;
    await join(session.name);
    connect();
  } catch {
    setTimeout(() => { rejoining = false; rejoin(); }, 10_000);
    return;
  }
  rejoining = false;
}

// ---------- Hauptansicht ----------

let mainReady = false;
function enterMain() {
  $('join').hidden = true;
  $('main').hidden = false;
  if (mainReady) return;
  mainReady = true;

  state.map = createMap($('map'), { onUserMove: () => { state.autoCamera = false; $('btn-center').hidden = false; } });
  state.follower = createFollower({
    fetchRoute: (from, to) => api.route(state.auth, from, to),
    onRoute: (route) => {
      if (state.together) return;
      const t = state.members.get(state.follower.targetId);
      state.map.setRoute(route.coords, t?.color || '#4ade80');
      if (state.autoCamera) moveCamera(true);
    },
    onInfo: renderNavInfo,
  });

  wakeLock.enable();
  connect();
  state.stopTracking = startTracking({
    onLocal: onMyPosition,
    onSend: (p) => api.sendPos(state.auth, p).catch((e) => { if (e.status === 401 || e.status === 404) rejoin(); }),
    onError: (err) => toast(err.code === 1
      ? 'Standort ist blockiert. Bitte in den Browser-Einstellungen erlauben.'
      : 'Kein GPS-Signal …'),
  });

  // Im Hintergrund wird nichts angezeigt – Live-Verbindung trennen spart Akku.
  // Der Standort wird (soweit der Browser das erlaubt) trotzdem weiter gesendet.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      state.es?.close();
      state.es = null;
      setStatus(false);
    } else if (!state.es) {
      connect();
    }
  });

  $('btn-center').onclick = () => { state.autoCamera = true; $('btn-center').hidden = true; moveCamera(true); };
  $('nav-stop').onclick = () => stopFollow();
  $('nav-radius').textContent = fmtDist(session.radius);
  $('nav-radius').onclick = () => {
    const i = RADII.indexOf(session.radius);
    session.radius = RADII[(i + 1) % RADII.length];
    $('nav-radius').textContent = fmtDist(session.radius);
    state.together = null; // neu einordnen, ohne Warnung
    evaluateFollow();
    if (state.autoCamera) moveCamera(true);
  };
  $('btn-leave').onclick = leave;
  $('people-list').onclick = (e) => {
    const b = e.target.closest('button[data-id]');
    if (b) {
      if (state.follower.targetId === b.dataset.id) stopFollow();
      else startFollow(b.dataset.id);
      return;
    }
    const li = e.target.closest('li[data-id]');
    if (li) showPerson(li.dataset.id);
  };
  setupSheet();
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--nav-h', $('nav').hidden ? '0px' : `${$('nav').offsetHeight + 12}px`);
  }).observe($('nav'));

  renderPeople();
}

function connect() {
  state.es?.close();
  state.es = api.events(state.auth, {
    open: () => setStatus(true),
    error: (es) => {
      setStatus(false);
      // Endgültig zu = Server kennt uns nicht mehr -> neu beitreten
      if (es.readyState === EventSource.CLOSED) rejoin();
    },
    snapshot: (s) => { applySnapshot(s); renderPeople(); refreshMarkers(); },
    member: (m) => {
      const old = state.members.get(m.id);
      state.members.set(m.id, { ...old, ...m, pos: m.pos || old?.pos || null });
      schedulePeople();
      refreshMarkers();
    },
    leave: ({ id }) => {
      if (id === state.auth.id) return rejoin();
      const who = state.members.get(id);
      state.members.delete(id);
      state.map.removeMarker(id);
      if (state.follower.targetId === id) {
        stopFollow();
        toast(`${who?.name || 'Die Person'} ist nicht mehr dabei.`);
      }
      schedulePeople();
    },
    pos: (batch) => {
      for (const [id, lat, lng, acc, hdg, spd, t] of batch) {
        const m = state.members.get(id);
        if (m) m.pos = { lat, lng, acc, hdg, spd, t };
      }
      refreshMarkers();
      schedulePeople();
      evaluateFollow();
    },
  });
}

function applySnapshot(s) {
  const next = new Map(s.members.map((m) => [m.id, m]));
  // Wer inzwischen weg ist (z. B. während die Verbindung weg war), verschwindet auch von der Karte
  for (const id of state.members.keys()) {
    if (next.has(id) || id === state.auth?.id) continue;
    state.map?.removeMarker(id);
    if (state.follower?.targetId === id) stopFollow();
  }
  state.members = next;
}

// ---------- Standort ----------

function onMyPosition(p) {
  const first = !state.myPos;
  state.myPos = p;
  const me = state.members.get(state.auth.id);
  state.map.setMarker(state.auth.id, { lat: p.lat, lng: p.lng, name: me?.name || session.name, color: '#fff', me: true });
  if (first) moveCamera(true);
  else if (state.autoCamera) moveCamera(false);
  evaluateFollow();
}

function moveCamera(force) {
  const now = Date.now();
  if (!force && now - state.lastCamera < CAMERA_EVERY_MS) return;
  state.lastCamera = now;
  const me = state.myPos;
  const target = state.members.get(state.follower?.targetId)?.pos;
  if (me && target) {
    const pts = [[me.lat, me.lng]];
    const n = state.together ? null : state.next;
    // Abbiegung in Sicht: nah ran an die Kreuzung, inkl. Stück danach. Sonst Überblick bis zur Person.
    if (n && n.dist < TURN_VIEW_M) {
      pts.push(n.at);
      if (n.after) pts.push(n.after);
      state.map.fit(pts, force, camPad(), 18);
    } else {
      pts.push([target.lat, target.lng]);
      state.map.fit(pts, force, camPad(), 17);
    }
  } else if (me) state.map.center([me.lat, me.lng], force);
}

/** Was oben (Leiste) und unten (Navigationskarte + Liste) die Karte verdeckt. */
function camPad() {
  const top = $('status').getBoundingClientRect().bottom;
  const nav = $('nav').hidden ? Infinity : $('nav').getBoundingClientRect().top;
  const sheet = $('people').getBoundingClientRect().top;
  return { top, bottom: window.innerHeight - Math.min(nav, sheet) };
}

/** Tipp auf eine Person in der Liste: Karte zu ihr, automatische Kamera pausiert. */
function showPerson(id) {
  if (id === state.auth.id) {
    state.autoCamera = true;
    $('btn-center').hidden = true;
    moveCamera(true);
    return;
  }
  const m = state.members.get(id);
  if (!m?.pos) return toast(`${m?.name || 'Die Person'} hat noch keinen Standort geteilt.`);
  state.autoCamera = false;
  $('btn-center').hidden = false;
  state.map.center([m.pos.lat, m.pos.lng], true);
}

function refreshMarkers() {
  const now = Date.now();
  for (const m of state.members.values()) {
    if (m.id === state.auth.id || !m.pos) continue;
    state.map.setMarker(m.id, {
      lat: m.pos.lat, lng: m.pos.lng, name: m.name, color: m.color,
      stale: !m.online || now - m.pos.t > STALE_MS,
      info: fmtSpeed(m.pos),
    });
  }
}

// ---------- Folgen ----------

function startFollow(id) {
  const t = state.members.get(id);
  if (!t) return;
  state.follower.start(id);
  state.autoCamera = true;
  $('btn-center').hidden = true;
  $('nav').hidden = false;
  state.next = null;
  state.together = null;
  $('nav').classList.remove('far');
  $('nav-state').textContent = '';
  $('nav-name').textContent = t.name;
  $('nav-dot').style.background = t.color;
  $('nav-dist').textContent = '';
  $('nav-turn').textContent = t.pos ? 'Route wird berechnet …' : 'Wartet auf Standort …';
  $('nav-road').textContent = '';
  $('nav-info').textContent = '';
  setSheet(true);
  renderPeople();
  evaluateFollow();
}

function stopFollow() {
  state.follower.stop();
  state.next = null;
  state.together = null;
  state.map.clearRoute();
  state.map.clearRadius();
  $('nav').hidden = true;
  renderPeople();
  if (state.autoCamera) moveCamera(true);
}

function evaluateFollow() {
  const id = state.follower?.targetId;
  if (!id) return;
  const t = state.members.get(id);
  if (!t?.pos) return;
  $('nav-gmaps').href = `https://www.google.com/maps/dir/?api=1&destination=${t.pos.lat},${t.pos.lng}&travelmode=driving`;
  state.map.setRadius([t.pos.lat, t.pos.lng], session.radius, t.color);
  if (!state.myPos) return;

  // Zusammen oder zu weit weg? Mit etwas Spielraum, damit es an der Grenze nicht hin- und herspringt.
  const R = session.radius;
  const d = distance(state.myPos, t.pos);
  const prev = state.together;
  const together = prev === true ? d <= R : prev === false ? d < R * 0.85 : d <= R;
  state.together = together;
  if (prev !== null && prev !== together) {
    if (together) toast(`Wieder zusammen mit ${t.name}.`);
    else {
      toast(`Du bist zu weit weg von ${t.name}. Das Navi zeigt dir den Weg.`);
      navigator.vibrate?.([200, 100, 200]);
    }
  }
  if (prev !== together) {
    if (together) { state.map.clearRoute(); state.next = null; }
    if (state.autoCamera) setTimeout(() => moveCamera(true), 0);
  }
  state.follower.evaluate(state.myPos, t.pos, { together });
}

function renderNavInfo(info) {
  const id = state.follower.targetId;
  if (!id) return;
  const t = state.members.get(id);
  $('nav').classList.toggle('far', !info.together && state.together === false);
  if (info.together) {
    state.next = null;
    $('nav-state').className = 'state ok';
    $('nav-state').textContent = 'IHR FAHRT ZUSAMMEN';
    $('nav-dist').textContent = fmtDist(info.direct);
    $('nav-turn').textContent = 'Abstand';
    $('nav-road').textContent = `Im Radius von ${fmtDist(session.radius)}`;
    const a = state.myPos && t?.pos ? relBearing(bearing(state.myPos, t.pos)) : 0;
    $('nav-dir').firstElementChild.style.transform = `rotate(${Math.round(a)}deg)`;
    const spd = fmtSpeed(t?.pos);
    const stale = t?.pos && Date.now() - t.pos.t > STALE_MS ? `Standort vor ${fmtAgo(t.pos.t)}` : '';
    $('nav-info').textContent = ['', spd, stale].filter((x, i) => !i || x).join(' · ');
    return;
  }
  if (state.together === false) {
    $('nav-state').className = 'state far';
    $('nav-state').textContent = `ZU WEIT WEG · ${fmtDist(info.direct ?? 0)} LUFTLINIE`;
  } else $('nav-state').textContent = '';
  const n = info.next || null;
  const changed = (n?.key || null) !== (state.next?.key || null);
  const wasNear = state.next && state.next.dist < TURN_VIEW_M;
  state.next = n;

  let arrow;
  if (n && n.angle !== null) {
    $('nav-dist').textContent = n.dist < 30 ? 'Jetzt' : `In ${fmtDist(n.dist)}`;
    $('nav-turn').textContent = n.dist < 30 ? n.text.charAt(0).toLowerCase() + n.text.slice(1) : n.text;
    $('nav-road').textContent = n.road;
    arrow = n.angle;
  } else {
    // Ziel ist die nächste Station (oder noch keine Route): Richtung per Luftlinie
    $('nav-dist').textContent = info.remaining !== undefined ? fmtDist(info.remaining) : info.direct !== undefined ? fmtDist(info.direct) : '';
    if (info.remaining !== undefined && info.remaining < 40) $('nav-dist').textContent = 'Gleich da:';
    $('nav-turn').textContent = info.remaining !== undefined && info.remaining < 40 ? `${t?.name || 'Die Person'} ist ganz nah` : n ? `bis ${t?.name || 'zum Ziel'}` : info.error ? 'Luftlinie · Route gerade nicht verfügbar' : info.remaining === undefined ? 'Luftlinie · Route wird berechnet …' : `bis ${t?.name || 'zum Ziel'}`;
    $('nav-road').textContent = '';
    arrow = state.myPos && t?.pos ? relBearing(bearing(state.myPos, t.pos)) : 0;
  }
  $('nav-dir').firstElementChild.style.transform = `rotate(${Math.round(arrow)}deg)`;

  const parts = [''];
  if (info.remaining !== undefined && n && n.angle !== null) parts.push(fmtDist(info.remaining));
  if (info.eta !== undefined && info.remaining >= 40) parts.push(`ca. ${fmtTime(info.eta)}`);
  const spd = fmtSpeed(t?.pos);
  if (spd) parts.push(spd === 'steht' ? 'steht' : spd);
  if (t?.pos && Date.now() - t.pos.t > STALE_MS) parts.push(`Standort vor ${fmtAgo(t.pos.t)}`);
  $('nav-info').textContent = parts.join(' · ');

  // Neue Abbiegung in Reichweite: Kamera sofort hinführen
  const near = n && n.dist < TURN_VIEW_M;
  if (state.autoCamera && (changed || near !== !!wasNear)) moveCamera(true);
}

/** Richtung relativ zur eigenen Fahrtrichtung (wenn bekannt), sonst nach Norden. */
function relBearing(b) {
  const h = state.myPos?.hdg;
  return Number.isFinite(h) && (state.myPos.spd ?? 0) > 2 ? b - h : b;
}

// ---------- Bottom Sheet (ziehen oder tippen) ----------

function setupSheet() {
  const sheet = $('people'), handle = $('people-toggle');
  let drag = null;
  handle.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    drag = { y: e.clientY, base: state.sheetCollapsed ? collapsedOffset() : 0, dy: 0 };
    handle.setPointerCapture(e.pointerId);
    sheet.classList.add('dragging');
  });
  handle.addEventListener('pointermove', (e) => {
    if (!drag) return;
    drag.dy = e.clientY - drag.y;
    const y = Math.max(0, Math.min(collapsedOffset(), drag.base + drag.dy));
    sheet.style.transform = y ? `translateY(${y}px)` : '';
  });
  const end = (e) => {
    if (!drag) return;
    const { dy } = drag;
    drag = null;
    sheet.classList.remove('dragging');
    if (e.type === 'pointercancel') return setSheet(state.sheetCollapsed);
    if (Math.abs(dy) < 8) setSheet(!state.sheetCollapsed);     // Tippen = umschalten
    else if (dy > 40) setSheet(true);
    else if (dy < -40) setSheet(false);
    else setSheet(state.sheetCollapsed);
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  // Tastatur (Enter/Leertaste) löst click ohne Pointer aus
  handle.addEventListener('click', (e) => { if (e.detail === 0) setSheet(!state.sheetCollapsed); });
  new ResizeObserver(() => { if (!drag) setSheet(state.sheetCollapsed, true); }).observe(sheet);
}

/** Wie weit das Sheet nach unten muss, damit nur noch der Griff zu sehen ist. */
function collapsedOffset() {
  const sheet = $('people'), handle = $('people-toggle');
  const pad = parseFloat(getComputedStyle(sheet).paddingBottom) || 0;
  return Math.max(0, sheet.offsetHeight - (handle.offsetTop + handle.offsetHeight) - pad);
}

function setSheet(collapsed, quiet) {
  const sheet = $('people');
  const was = state.sheetCollapsed;
  state.sheetCollapsed = collapsed;
  if (collapsed) sheet.scrollTop = 0;
  const y = collapsed ? collapsedOffset() : 0;
  sheet.style.transform = y ? `translateY(${y}px)` : '';
  sheet.classList.toggle('collapsed', collapsed);
  $('people-toggle').setAttribute('aria-expanded', String(!collapsed));
  document.documentElement.style.setProperty('--people-h', `${sheet.offsetHeight - y}px`);
  if (!quiet && was !== collapsed && state.autoCamera) moveCamera(true);
}

// ---------- Personenliste ----------

let peopleTimer = null;
function schedulePeople() {
  if (!peopleTimer) peopleTimer = setTimeout(() => { peopleTimer = null; renderPeople(); }, 2000);
}

function renderPeople() {
  const list = [...state.members.values()].sort((a, b) => (a.id === state.auth.id ? -1 : b.id === state.auth.id ? 1 : a.name.localeCompare(b.name)));
  $('people-count').textContent = list.length;
  const now = Date.now();
  $('people-list').innerHTML = list.map((m) => {
    const isMe = m.id === state.auth.id;
    let sub;
    if (isMe) sub = 'Du';
    else if (!m.pos) sub = m.online ? 'noch kein Standort' : 'offline';
    else {
      const d = state.myPos ? fmtDist(distance(state.myPos, m.pos)) + ' entfernt' : '';
      const age = now - m.pos.t > STALE_MS ? ` · vor ${fmtAgo(m.pos.t)}` : '';
      const spd = fmtSpeed(m.pos);
      sub = (m.online ? '' : 'offline · ') + [d, spd].filter(Boolean).join(' · ') + age;
    }
    const active = state.follower?.targetId === m.id;
    return `<li class="${m.online || isMe ? '' : 'off'}" data-id="${m.id}">
      <span class="avatar" style="background:${isMe ? '#fff' : m.color}">${esc((m.name.trim()[0] || '?').toUpperCase())}</span>
      <div class="grow"><div class="name">${esc(m.name)}</div><div class="sub">${esc(sub)}</div></div>
      ${isMe ? '' : `<button data-id="${m.id}" class="${active ? 'active' : ''}">${active ? 'Folge ich' : 'Folgen'}</button>`}
    </li>`;
  }).join('') + (list.length <= 1 ? '<li class="empty">Noch niemand sonst da. Wer die Seite öffnet und einen Namen eingibt, erscheint hier.</li>' : '');
}

// ---------- Sonstiges ----------

/** Gruppe verlassen: Server löscht Mitglied und Standort sofort, GPS und Display-Sperre aus. */
async function leave() {
  if (!(await ask('dlg-leave'))) return;
  state.stopTracking?.();
  state.es?.close();
  wakeLock.disable();
  try { await api.leave(state.auth); } catch { /* Server räumt sonst nach Timeout auf */ }
  session.auth = null;
  session.left = true; // Name bleibt gespeichert, aber kein automatisches Wiederbeitreten
  location.href = '/';
}

function setStatus(on) {
  $('status').className = `chip ${on ? 'on' : 'off'}`;
  $('status').lastChild.textContent = on ? 'Live' : 'Getrennt';
  $('status').title = on ? 'Verbunden' : 'Getrennt';
}

/** Material-Dialog öffnen, true bei Bestätigung. */
function ask(id) {
  const d = $(id);
  return new Promise((res) => {
    d.onclose = () => res(d.returnValue === 'yes');
    d.returnValue = '';
    d.showModal();
  });
}

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

const fmtDist = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 10_000 ? 1 : 0).replace('.', ',')} km`);
const fmtTime = (s) => (s < 60 ? '1 min' : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);
const fmtAgo = (t) => fmtTime((Date.now() - t) / 1000);
/** Tempo aus m/s als Text. Nur bei frischem Standort, sonst wäre der Wert irreführend. */
const fmtSpeed = (p) => {
  if (!p || !Number.isFinite(p.spd) || Date.now() - p.t > SPEED_FRESH_MS) return '';
  return p.spd < 1.5 ? 'steht' : `${Math.round(p.spd * 3.6)} km/h`;
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
