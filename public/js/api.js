// Alles, was mit dem Server redet.
async function req(method, path, { body, auth, keepalive } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (auth) headers.authorization = `Member ${auth.id}.${auth.token}`;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined, keepalive });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  join: (body) => req('POST', '/api/join', { body }),
  // keepalive: Abmelden kommt auch an, wenn die Seite direkt danach schließt
  leave: (auth) => req('POST', '/api/leave', { auth, keepalive: true }),
  sendPos: (auth, pos) => req('POST', '/api/pos', { body: pos, auth }),
  route: (auth, from, to) => req('GET', `/api/route?from=${from.lat},${from.lng}&to=${to.lat},${to.lng}`, { auth }),

  /** Live-Stream. handlers: { snapshot, member, leave, pos, open, error } */
  events(auth, handlers) {
    const es = new EventSource(`/api/events?m=${encodeURIComponent(auth.id)}&t=${encodeURIComponent(auth.token)}`);
    for (const ev of ['snapshot', 'member', 'leave', 'pos']) {
      es.addEventListener(ev, (e) => handlers[ev]?.(JSON.parse(e.data)));
    }
    es.onopen = () => handlers.open?.();
    es.onerror = () => handlers.error?.(es);
    return es;
  },
};
