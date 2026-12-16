// App-Steuerung: verbindet Server, Standort, Karte und Oberfläche.
import { api } from './api.js?v=6';
import { session } from './session.js?v=6';
import { wakeLock } from './wakelock.js?v=6';
import { startTracking, distance, bearing } from './geo.js?v=6';
import { createMap } from './map.js?v=6';
import { createFollower } from './follow.js?v=6';

const $ = (id) => document.getElementById(id);
const STALE_MS = 2 * 60_000;
const CAMERA_EVERY_MS = 5000;
const SPEED_FRESH_MS = 45_000;
// Alle landen in derselben Lobby. Der Server kann mehrere Lobbys – für getrennte Gruppen
// müsste man nur hier wieder einen Code pro Gruppe vergeben.
const LOBBY = 'HAUPT';

const state = {
  code: LOBBY,
  auth: null,           // { id, token }
  members: new Map(),   // id -> { id, name, color, pos, online }
  myPos: null,          // eigener Standort, lokal (frischer als der Server-Stand)
  autoCamera: true,
  lastCamera: 0,
  es: null,
  stopTracking: null,
  map: null,
  follower: null,
};

// ---------- Start ----------

boot();

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

  $('name').value = session.name;

  // Schon mal dabei gewesen? Dann direkt wieder rein.
  if (session.name && session.auth(state.code)) {
    try {
      await join(session.name);
      return;
    } catch { /* Fallback: Startseite */ }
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
    await join(name);
  } catch (err) {
    $('join-error').textContent = err.message || 'Verbindung fehlgeschlagen';
    $('join-error').hidden = false;
  } finally {
    btn.disabled = false;
  }
}

/** Beitreten (der Server legt die Lobby bei Bedarf selbst an). */
async function join(name) {
  const prev = session.auth(state.code) || {};
  const res = await api.join(state.code, { name, id: prev.id, token: prev.token });
  state.auth = { id: res.id, token: res.token };
  session.setAuth(state.code, state.auth);
  applySnapshot(res.lobby);
  enterMain();
}

/** Nach Verlust der Mitgliedschaft (z. B. Server-Neustart) still neu beitreten. */
let rejoining = false;
async function rejoin() {
  if (rejoining) return;
  rejoining = true;
  try {
    session.clearAuth(state.code);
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
    fetchRoute: (from, to) => api.route(state.code, state.auth, from, to),
    onRoute: (route) => {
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
    onSend: (p) => api.sendPos(state.code, state.auth, p).catch((e) => { if (e.status === 401 || e.status === 404) rejoin(); }),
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

  $('btn-share').onclick = share;
  $('btn-center').onclick = () => { state.autoCamera = true; $('btn-center').hidden = true; moveCamera(true); };
  $('nav-stop').onclick = () => stopFollow();
  $('btn-leave').onclick = leave;
  $('people-toggle').onclick = () => $('people').classList.toggle('collapsed');
  $('people-list').onclick = (e) => {
    const b = e.target.closest('button[data-id]');
    if (!b) return;
    if (state.follower.targetId === b.dataset.id) stopFollow();
    else startFollow(b.dataset.id);
  };
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--people-h', `${$('people').offsetHeight}px`);
  }).observe($('people'));
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--nav-h', $('nav').hidden ? '0px' : `${$('nav').offsetHeight + 12}px`);
  }).observe($('nav'));

  renderPeople();
}

function connect() {
  state.es?.close();
  state.es = api.events(state.code, state.auth, {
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
  state.members = new Map(s.members.map((m) => [m.id, m]));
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
  if (me && target) state.map.fit([[me.lat, me.lng], [target.lat, target.lng]], force);
  else if (me) state.map.center([me.lat, me.lng], force);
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
  $('nav-name').textContent = t.name;
  $('nav-dot').style.background = t.color;
  $('nav-info').textContent = t.pos ? 'Route wird berechnet …' : 'Wartet auf Standort der Person …';
  $('people').classList.add('collapsed');
  renderPeople();
  evaluateFollow();
}

function stopFollow() {
  state.follower.stop();
  state.map.clearRoute();
  $('nav').hidden = true;
  renderPeople();
}

function evaluateFollow() {
  const id = state.follower?.targetId;
  if (!id) return;
  const t = state.members.get(id);
  if (!t?.pos) return;
  $('nav-gmaps').href = `https://www.google.com/maps/dir/?api=1&destination=${t.pos.lat},${t.pos.lng}&travelmode=driving`;
  if (state.myPos) {
    $('nav-dir').firstElementChild.style.transform = `rotate(${bearing(state.myPos, t.pos)}deg)`;
    state.follower.evaluate(state.myPos, t.pos);
  }
}

function renderNavInfo(info) {
  const t = state.members.get(state.follower.targetId);
  const parts = [];
  if (info.remaining !== undefined) parts.push(fmtDist(info.remaining), `ca. ${fmtTime(info.eta)}`);
  else if (info.error) parts.push('Route gerade nicht verfügbar');
  if (info.direct !== undefined) parts.push(`Luftlinie ${fmtDist(info.direct)}`);
  const spd = fmtSpeed(t?.pos);
  if (spd) parts.push(spd === 'steht' ? 'steht gerade' : `fährt ${spd}`);
  if (t?.pos && Date.now() - t.pos.t > STALE_MS) parts.push(`Standort von vor ${fmtAgo(t.pos.t)}`);
  $('nav-info').textContent = parts.join(' · ');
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
    return `<li class="${m.online || isMe ? '' : 'off'}">
      <span class="avatar" style="background:${isMe ? '#fff' : m.color}">${esc((m.name.trim()[0] || '?').toUpperCase())}</span>
      <div class="grow"><div class="name">${esc(m.name)}</div><div class="sub">${esc(sub)}</div></div>
      ${isMe ? '' : `<button data-id="${m.id}" class="${active ? 'active' : ''}">${active ? 'Folge ich' : 'Folgen'}</button>`}
    </li>`;
  }).join('');
}

// ---------- Sonstiges ----------

async function share() {
  const url = location.origin;
  try {
    if (navigator.share) await navigator.share({ title: 'Friends Follow', text: 'Komm auch rein, dann finden wir uns unterwegs:', url });
    else { await navigator.clipboard.writeText(url); toast('Link kopiert'); }
  } catch { /* abgebrochen */ }
}

async function leave() {
  if (!(await ask('dlg-leave'))) return;
  try { await api.leave(state.code, state.auth); } catch { /* egal */ }
  session.clearAuth(state.code);
  state.stopTracking?.();
  state.es?.close();
  wakeLock.disable();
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
