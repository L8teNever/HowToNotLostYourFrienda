//! Lobbys, Mitglieder und Live-Verteilung – rein im Arbeitsspeicher, nichts wird gespeichert.
//!
//! Jede Lobby hat einen Broadcast-Kanal. Jede offene SSE-Verbindung hört darauf.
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

const CODE_CHARS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // ohne 0/O/1/I
const CODE_LEN: usize = 5;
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

pub struct Lobby {
    pub code: String,
    touched: u64,
    pub members: HashMap<String, Member>,
    color_idx: usize,
    tx: broadcast::Sender<Event>,
    pending: HashMap<String, Pos>,
    flush_scheduled: bool,
}

impl Lobby {
    fn new(code: String) -> Self {
        let (tx, _) = broadcast::channel(64);
        Self { code, touched: now_ms(), members: HashMap::new(), color_idx: 0, tx, pending: HashMap::new(), flush_scheduled: false }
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
        json!({ "code": self.code, "members": members })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.tx.subscribe()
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
    pub lobby: serde_json::Value,
}

/// Der gemeinsame Zustand aller Lobbys.
pub struct Store {
    cfg: Config,
    lobbies: Mutex<HashMap<String, Lobby>>,
}

pub fn normalize_code(code: &str) -> String {
    code.trim().to_ascii_uppercase()
}

pub fn is_valid_code(code: &str) -> bool {
    code.len() == CODE_LEN && code.bytes().all(|b| CODE_CHARS.contains(&b))
}

fn random_string(len: usize, alphabet: &[u8]) -> String {
    let mut rng = rand::rng();
    (0..len).map(|_| alphabet[rng.random_range(0..alphabet.len())] as char).collect()
}

const URL_SAFE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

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
        Arc::new(Self { cfg, lobbies: Mutex::new(HashMap::new()) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Lobby>> {
        self.lobbies.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn stats(&self) -> serde_json::Value {
        let lobbies = self.lock();
        let online: u32 = lobbies.values().flat_map(|l| l.members.values()).map(|m| m.connections).sum();
        json!({ "ok": true, "lobbies": lobbies.len(), "clients": online })
    }

    fn create_in(&self, lobbies: &mut HashMap<String, Lobby>, code: Option<String>) -> ApiResult<String> {
        if lobbies.len() >= self.cfg.max_lobbies {
            return Err(HttpError::new(503, "Zu viele Lobbys, bitte später erneut versuchen"));
        }
        let code = match code {
            Some(c) => c,
            None => loop {
                let c = random_string(CODE_LEN, CODE_CHARS);
                if !lobbies.contains_key(&c) {
                    break c;
                }
            },
        };
        lobbies.insert(code.clone(), Lobby::new(code.clone()));
        Ok(code)
    }

    pub fn create_lobby(&self) -> ApiResult<String> {
        let mut lobbies = self.lock();
        self.create_in(&mut lobbies, None)
    }

    pub fn exists(&self, code: &str) -> bool {
        self.lock().contains_key(&normalize_code(code))
    }

    /// Beitreten oder (mit gültiger id+token) wieder einsteigen.
    /// Nach einem Server-Neustart sind alle Lobbys weg. Damit alle mit dem alten Link wieder
    /// zusammenfinden, wird eine Lobby mit gültigem Code beim Beitreten neu angelegt.
    pub fn join(&self, code: &str, name: &str, id: Option<&str>, token: Option<&str>) -> ApiResult<JoinResult> {
        let code = normalize_code(code);
        let name: String = name.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(24).collect();
        if name.is_empty() {
            return Err(HttpError::new(400, "Name fehlt"));
        }

        let mut lobbies = self.lock();
        if !lobbies.contains_key(&code) {
            if !is_valid_code(&code) {
                return Err(HttpError::new(404, "Lobby nicht gefunden"));
            }
            self.create_in(&mut lobbies, Some(code.clone()))?;
        }
        let max_members = self.cfg.max_members;
        let lobby = lobbies.get_mut(&code).expect("lobby exists");
        lobby.touched = now_ms();

        // Wieder einsteigen?
        if let (Some(id), Some(token)) = (id, token) {
            if lobby.auth(id, token).is_ok() {
                let m = lobby.members.get_mut(id).expect("member exists");
                m.name = name;
                m.last_seen = now_ms();
                let (id, token, member) = (m.id.clone(), m.token.clone(), serde_json::to_value(m.public()).unwrap());
                let m = &lobby.members[&id];
                lobby.emit_member(m);
                return Ok(JoinResult { id, token, member, lobby: lobby.snapshot() });
            }
        }

        if lobby.members.len() >= max_members {
            return Err(HttpError::new(409, "Lobby ist voll"));
        }
        let member = Member {
            id: random_string(8, URL_SAFE),
            token: random_string(24, URL_SAFE),
            name,
            color: COLORS[lobby.color_idx % COLORS.len()],
            pos: None,
            connections: 0,
            last_seen: now_ms(),
        };
        lobby.color_idx += 1;
        lobby.emit_member(&member);
        let result = JoinResult {
            id: member.id.clone(),
            token: member.token.clone(),
            member: serde_json::to_value(member.public()).unwrap(),
            lobby: serde_json::Value::Null,
        };
        lobby.members.insert(member.id.clone(), member);
        Ok(JoinResult { lobby: lobby.snapshot(), ..result })
    }

    pub fn leave(&self, code: &str, id: &str, token: &str) -> ApiResult<()> {
        let mut lobbies = self.lock();
        let lobby = lobbies.get_mut(&normalize_code(code)).ok_or_else(|| HttpError::new(404, "Lobby nicht gefunden"))?;
        lobby.auth(id, token)?;
        lobby.members.remove(id);
        lobby.pending.remove(id);
        lobby.touched = now_ms();
        lobby.emit("leave", json!({ "id": id }).to_string());
        Ok(())
    }

    /// Prüft die Anmeldung, ohne etwas zu ändern.
    pub fn check_auth(&self, code: &str, id: &str, token: &str) -> ApiResult<()> {
        let lobbies = self.lock();
        let lobby = lobbies.get(&normalize_code(code)).ok_or_else(|| HttpError::new(404, "Lobby nicht gefunden"))?;
        lobby.auth(id, token).map(|_| ())
    }

    /// Position übernehmen. Verschickt wird gebündelt (siehe `flush`).
    pub fn update_position(
        self: &Arc<Self>,
        code: &str,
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
        let code = normalize_code(code);
        let mut lobbies = self.lock();
        let lobby = lobbies.get_mut(&code).ok_or_else(|| HttpError::new(404, "Lobby nicht gefunden"))?;
        lobby.auth(id, token)?;
        let pos = Pos {
            lat: round(lat, 6),
            lng: round(lng, 6),
            acc: clean_opt(acc, 0),
            hdg: clean_opt(hdg, 0),
            spd: clean_opt(spd, 1),
            t: now_ms(),
        };
        let m = lobby.members.get_mut(id).expect("member exists");
        m.pos = Some(pos.clone());
        m.last_seen = now_ms();
        lobby.touched = now_ms();
        lobby.pending.insert(id.to_string(), pos);

        if !lobby.flush_scheduled {
            lobby.flush_scheduled = true;
            let store = Arc::clone(self);
            let delay = Duration::from_millis(self.cfg.broadcast_interval_ms);
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                store.flush(&code);
            });
        }
        Ok(())
    }

    /// Gesammelte Positionen als ein kompaktes Paket verschicken:
    /// `[[id, lat, lng, acc, hdg, spd, t], ...]`
    fn flush(&self, code: &str) {
        let mut lobbies = self.lock();
        let Some(lobby) = lobbies.get_mut(code) else { return };
        lobby.flush_scheduled = false;
        if lobby.pending.is_empty() {
            return;
        }
        let batch: Vec<_> = lobby.pending.drain().map(|(id, p)| json!([id, p.lat, p.lng, p.acc, p.hdg, p.spd, p.t])).collect();
        lobby.emit("pos", serde_json::to_string(&batch).unwrap_or_default());
    }

    /// Live-Verbindung öffnen: liefert Snapshot + Empfänger und markiert das Mitglied als online.
    pub fn connect(&self, code: &str, id: &str, token: &str) -> ApiResult<(String, serde_json::Value, broadcast::Receiver<Event>)> {
        let code = normalize_code(code);
        let mut lobbies = self.lock();
        let lobby = lobbies.get_mut(&code).ok_or_else(|| HttpError::new(404, "Lobby nicht gefunden"))?;
        lobby.auth(id, token)?;
        let rx = lobby.subscribe();
        let m = lobby.members.get_mut(id).expect("member exists");
        m.connections += 1;
        m.last_seen = now_ms();
        if m.connections == 1 {
            let m = &lobby.members[id];
            lobby.emit_member(m);
        }
        Ok((code, lobby.snapshot(), rx))
    }

    /// Live-Verbindung geschlossen.
    pub fn disconnect(&self, code: &str, id: &str) {
        let mut lobbies = self.lock();
        let Some(lobby) = lobbies.get_mut(code) else { return };
        let Some(m) = lobby.members.get_mut(id) else { return };
        m.connections = m.connections.saturating_sub(1);
        m.last_seen = now_ms();
        if m.connections == 0 {
            let m = &lobby.members[id];
            lobby.emit_member(m);
        }
    }

    /// Inaktive Mitglieder und leere Lobbys entfernen.
    pub fn cleanup(&self) {
        let now = now_ms();
        let mut lobbies = self.lock();
        for lobby in lobbies.values_mut() {
            let gone: Vec<String> = lobby
                .members
                .values()
                .filter(|m| m.connections == 0 && now.saturating_sub(m.last_seen) > self.cfg.member_timeout_ms)
                .map(|m| m.id.clone())
                .collect();
            for id in gone {
                lobby.members.remove(&id);
                lobby.emit("leave", json!({ "id": id }).to_string());
            }
        }
        // Lobby löschen schließt auch ihren Kanal -> offene Streams enden
        lobbies.retain(|_, l| !(l.members.is_empty() && now.saturating_sub(l.touched) > self.cfg.lobby_timeout_ms));
    }
}

/// Wird beim Ende eines SSE-Streams fallen gelassen und meldet das Mitglied offline.
pub struct OnlineGuard {
    pub store: Arc<Store>,
    pub code: String,
    pub id: String,
}

impl Drop for OnlineGuard {
    fn drop(&mut self) {
        self.store.disconnect(&self.code, &self.id);
    }
}
