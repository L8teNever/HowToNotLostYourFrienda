//! Die eine Gruppe: Mitglieder und Live-Verteilung – rein im Arbeitsspeicher, nichts wird gespeichert.
//!
//! Alle, die die Seite öffnen, sind in derselben Gruppe. Sie hat einen Broadcast-Kanal,
//! jede offene SSE-Verbindung hört darauf.
//! Positionen werden gesammelt und alle `broadcast_interval_ms` als ein Paket verschickt.
//! Wer später mehrere Instanzen will (z. B. Redis), ersetzt nur dieses Modul.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rand::Rng;
use serde::Serialize;
use serde_json::json;
use tokio::sync::broadcast;

use crate::config::Config;
use crate::error::{ApiResult, HttpError};

const COLORS: [&str; 8] = ["#4ade80", "#60a5fa", "#f472b6", "#facc15", "#fb923c", "#a78bfa", "#2dd4bf", "#f87171"];

/// Ein Live-Ereignis: (SSE-Eventname, JSON-Daten). Arc, damit es nur einmal serialisiert wird.
pub type Event = Arc<(&'static str, String)>;

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[derive(Clone, Serialize, Debug)]
pub struct Pos {
    pub lat: f64,
    pub lng: f64,
    pub acc: Option<f64>,
    pub hdg: Option<f64>,
    pub spd: Option<f64>,
    pub t: u64,
}

pub struct Member {
    pub id: String,
    token: String,
    pub name: String,
    pub color: &'static str,
    pub pos: Option<Pos>,
    /// Anzahl offener Live-Verbindungen (mehrere Tabs möglich)
    connections: u32,
    pub last_seen: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicMember<'a> {
    id: &'a str,
    name: &'a str,
    color: &'a str,
    pos: &'a Option<Pos>,
    online: bool,
    last_seen: u64,
}

impl Member {
    pub fn public(&self) -> PublicMember<'_> {
        PublicMember {
            id: &self.id,
            name: &self.name,
            color: self.color,
            pos: &self.pos,
            online: self.connections > 0,
            last_seen: self.last_seen,
        }
    }
}

pub struct Group {
    pub members: HashMap<String, Member>,
    color_idx: usize,
    tx: broadcast::Sender<Event>,
    pending: HashMap<String, Pos>,
    flush_scheduled: bool,
}

impl Group {
    fn new() -> Self {
        let (tx, _) = broadcast::channel(64);
        Self { members: HashMap::new(), color_idx: 0, tx, pending: HashMap::new(), flush_scheduled: false }
    }

    fn emit(&self, event: &'static str, data: String) {
        // Fehler = gerade niemand verbunden, das ist ok
        let _ = self.tx.send(Arc::new((event, data)));
    }

    fn emit_member(&self, m: &Member) {
        self.emit("member", serde_json::to_string(&m.public()).unwrap_or_default());
    }

    pub fn snapshot(&self) -> serde_json::Value {
        let members: Vec<_> = self.members.values().map(|m| m.public()).collect();
        json!({ "members": members })
    }

    fn auth(&self, id: &str, token: &str) -> ApiResult<&Member> {
        match self.members.get(id) {
            Some(m) if !token.is_empty() && safe_eq(&m.token, token) => Ok(m),
            _ => Err(HttpError::new(401, "Nicht angemeldet")),
        }
    }
}

pub struct JoinResult {
    pub id: String,
    pub token: String,
    pub member: serde_json::Value,
    pub group: serde_json::Value,
}

/// Gemeinsamer Zustand: die eine Gruppe.
pub struct Store {
    cfg: Config,
    group: Mutex<Group>,
}

fn random_string(len: usize, alphabet: &[u8]) -> String {
    let mut rng = rand::rng();
    (0..len).map(|_| alphabet[rng.random_range(0..alphabet.len())] as char).collect()
}

const URL_SAFE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn valid_key(v: &str, len: usize) -> bool {
    v.len() == len && v.bytes().all(|c| URL_SAFE.contains(&c))
}

fn safe_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn round(v: f64, digits: i32) -> f64 {
    let f = 10f64.powi(digits);
    (v * f).round() / f
}

fn clean_opt(v: Option<f64>, digits: i32) -> Option<f64> {
    v.filter(|x| x.is_finite()).map(|x| round(x, digits))
}

impl Store {
    pub fn new(cfg: Config) -> Arc<Self> {
        Arc::new(Self { cfg, group: Mutex::new(Group::new()) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Group> {
        self.group.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn stats(&self) -> serde_json::Value {
        let g = self.lock();
        let online: u32 = g.members.values().map(|m| m.connections).sum();
        json!({ "ok": true, "members": g.members.len(), "clients": online })
    }

    /// Beitreten oder (mit gültiger id+token) wieder einsteigen, z. B. nach Neuladen.
    pub fn join(&self, name: &str, id: Option<&str>, token: Option<&str>) -> ApiResult<JoinResult> {
        let name: String = name.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(24).collect();
        if name.is_empty() {
            return Err(HttpError::new(400, "Name fehlt"));
        }
        let max_members = self.cfg.max_members;
        let mut guard = self.lock();
        let g = &mut *guard;

        // Wieder einsteigen?
        if let (Some(id), Some(token)) = (id, token) {
            if g.auth(id, token).is_ok() {
                let m = g.members.get_mut(id).expect("member exists");
                m.name = name;
                m.last_seen = now_ms();
                let (id, token, member) = (m.id.clone(), m.token.clone(), serde_json::to_value(m.public()).unwrap());
                let m = &g.members[&id];
                g.emit_member(m);
                return Ok(JoinResult { id, token, member, group: g.snapshot() });
            }
        }

        if g.members.len() >= max_members {
            return Err(HttpError::new(409, "Gruppe ist voll"));
        }
        // Gerät kennt schon id+token, der Server aber nicht mehr (z. B. nach Neustart):
        // gleiche Person mit gleicher id wieder anlegen, damit die anderen sie wiedererkennen.
        let known = match (id, token) {
            (Some(i), Some(t)) if valid_key(i, 8) && valid_key(t, 24) && !g.members.contains_key(i) => Some((i.to_string(), t.to_string())),
            _ => None,
        };
        let (id, token) = known.unwrap_or_else(|| (random_string(8, URL_SAFE), random_string(24, URL_SAFE)));
        let member = Member {
            id,
            token,
            name,
            color: COLORS[g.color_idx % COLORS.len()],
            pos: None,
            connections: 0,
            last_seen: now_ms(),
        };
        g.color_idx += 1;
        g.emit_member(&member);
        let result = JoinResult {
            id: member.id.clone(),
            token: member.token.clone(),
            member: serde_json::to_value(member.public()).unwrap(),
            group: serde_json::Value::Null,
        };
        g.members.insert(member.id.clone(), member);
        Ok(JoinResult { group: g.snapshot(), ..result })
    }

    /// Gruppe verlassen: Mitglied und Standort sofort löschen.
    pub fn leave(&self, id: &str, token: &str) -> ApiResult<()> {
        let mut g = self.lock();
        g.auth(id, token)?;
        g.members.remove(id);
        g.pending.remove(id);
        g.emit("leave", json!({ "id": id }).to_string());
        Ok(())
    }

    /// Prüft die Anmeldung, ohne etwas zu ändern.
    pub fn check_auth(&self, id: &str, token: &str) -> ApiResult<()> {
        self.lock().auth(id, token).map(|_| ())
    }

    /// Position übernehmen. Verschickt wird gebündelt (siehe `flush`).
    pub fn update_position(
        self: &Arc<Self>,
        id: &str,
        token: &str,
        lat: f64,
        lng: f64,
        acc: Option<f64>,
        hdg: Option<f64>,
        spd: Option<f64>,
    ) -> ApiResult<()> {
        if !lat.is_finite() || !lng.is_finite() || lat.abs() > 90.0 || lng.abs() > 180.0 {
            return Err(HttpError::new(400, "Ungültige Position"));
        }
        let mut guard = self.lock();
        let g = &mut *guard;
        g.auth(id, token)?;
        let pos = Pos {
            lat: round(lat, 6),
            lng: round(lng, 6),
            acc: clean_opt(acc, 0),
            hdg: clean_opt(hdg, 0),
            spd: clean_opt(spd, 1),
            t: now_ms(),
        };
        let m = g.members.get_mut(id).expect("member exists");
        m.pos = Some(pos.clone());
        m.last_seen = now_ms();
        g.pending.insert(id.to_string(), pos);

        if !g.flush_scheduled {
            g.flush_scheduled = true;
            let store = Arc::clone(self);
            let delay = Duration::from_millis(self.cfg.broadcast_interval_ms);
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                store.flush();
            });
        }
        Ok(())
    }

    /// Gesammelte Positionen als ein kompaktes Paket verschicken:
    /// `[[id, lat, lng, acc, hdg, spd, t], ...]`
    fn flush(&self) {
        let mut guard = self.lock();
        let g = &mut *guard;
        g.flush_scheduled = false;
        if g.pending.is_empty() {
            return;
        }
        let batch: Vec<_> = g.pending.drain().map(|(id, p)| json!([id, p.lat, p.lng, p.acc, p.hdg, p.spd, p.t])).collect();
        g.emit("pos", serde_json::to_string(&batch).unwrap_or_default());
    }

    /// Live-Verbindung öffnen: liefert Snapshot + Empfänger und markiert das Mitglied als online.
    pub fn connect(&self, id: &str, token: &str) -> ApiResult<(serde_json::Value, broadcast::Receiver<Event>)> {
        let mut guard = self.lock();
        let g = &mut *guard;
        g.auth(id, token)?;
        let rx = g.tx.subscribe();
        let m = g.members.get_mut(id).expect("member exists");
        m.connections += 1;
        m.last_seen = now_ms();
        if m.connections == 1 {
            let m = &g.members[id];
            g.emit_member(m);
        }
        Ok((g.snapshot(), rx))
    }

    /// Live-Verbindung geschlossen.
    pub fn disconnect(&self, id: &str) {
        let mut guard = self.lock();
        let g = &mut *guard;
        let Some(m) = g.members.get_mut(id) else { return };
        m.connections = m.connections.saturating_sub(1);
        m.last_seen = now_ms();
        if m.connections == 0 {
            let m = &g.members[id];
            g.emit_member(m);
        }
    }

    /// Mitglieder entfernen, die lange nicht mehr verbunden waren.
    pub fn cleanup(&self) {
        let now = now_ms();
        let mut g = self.lock();
        let gone: Vec<String> = g
            .members
            .values()
            .filter(|m| m.connections == 0 && now.saturating_sub(m.last_seen) > self.cfg.member_timeout_ms)
            .map(|m| m.id.clone())
            .collect();
        for id in gone {
            g.members.remove(&id);
            g.pending.remove(&id);
            g.emit("leave", json!({ "id": id }).to_string());
        }
    }
}

/// Wird beim Ende eines SSE-Streams fallen gelassen und meldet das Mitglied offline.
pub struct OnlineGuard {
    pub store: Arc<Store>,
    pub id: String,
}

impl Drop for OnlineGuard {
    fn drop(&mut self) {
        self.store.disconnect(&self.id);
    }
}
