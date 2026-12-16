//! Routing-Fassade: wählt den Anbieter und cached Ergebnisse.
//!
//! Neuer Anbieter (z. B. Valhalla, GraphHopper): Variante in `Provider` ergänzen und in
//! `Provider::route` behandeln. Ergebnis ist immer `Route` mit Google-Polyline (Präzision 5).

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::config::Config;

#[derive(Clone, Copy, Debug)]
pub struct LatLng {
    pub lat: f64,
    pub lng: f64,
}

impl LatLng {
    /// "lat,lng" parsen
    pub fn parse(s: &str) -> Option<Self> {
        let (a, b) = s.split_once(',')?;
        let (lat, lng) = (a.trim().parse::<f64>().ok()?, b.trim().parse::<f64>().ok()?);
        (lat.is_finite() && lng.is_finite() && lat.abs() <= 90.0 && lng.abs() <= 180.0).then_some(Self { lat, lng })
    }
}

#[derive(Clone, Serialize, Debug)]
pub struct Route {
    pub polyline: String,
    pub distance: u64,
    pub duration: u64,
    /// Abbiege-Punkte (nur das Nötigste, damit die Antwort klein bleibt)
    pub steps: Vec<Step>,
}

/// Ein Manöver: Ort, Art (turn, roundabout, …), Richtung (left, slight right, …),
/// Kreisverkehr-Ausfahrt und Straßenname.
#[derive(Clone, Serialize, Debug)]
pub struct Step {
    pub lat: f64,
    pub lng: f64,
    pub t: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub m: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<u32>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub n: String,
}

enum Provider {
    /// Mehrere Server: der erste, der antwortet, gewinnt (Ersatz bei Ausfall).
    Osrm { bases: Vec<String>, profile: String },
}

pub struct Router {
    provider: Provider,
    http: reqwest::Client,
    cache: Mutex<Cache>,
}

/// Kleiner LRU-Cache mit 60 s Gültigkeit.
struct Cache {
    max: usize,
    map: HashMap<String, (Instant, Route)>,
    order: VecDeque<String>,
}

const CACHE_TTL: Duration = Duration::from_secs(60);

impl Router {
    pub fn new(cfg: &Config) -> Self {
        let provider = match cfg.routing_provider.as_str() {
            "osrm" => Provider::Osrm {
                bases: cfg.osrm_url.split(',').map(|u| u.trim().trim_end_matches('/').to_string()).filter(|u| !u.is_empty()).collect(),
                profile: cfg.osrm_profile.clone(),
            },
            other => panic!("Unbekannter ROUTING_PROVIDER: {other}"),
        };
        let http = reqwest::Client::builder()
            .timeout(Duration::from_millis(cfg.route_timeout_ms))
            .user_agent("HowToNotLostYourFriends/1.0")
            .build()
            .expect("HTTP-Client");
        Self { provider, http, cache: Mutex::new(Cache { max: cfg.route_cache_size, map: HashMap::new(), order: VecDeque::new() }) }
    }

    /// Koordinaten auf ~50 m gerundet, damit mehrere Leute, die derselben Person folgen,
    /// sich Anfragen teilen.
    pub async fn route(&self, from: LatLng, to: LatLng) -> Result<Route, String> {
        let q = |v: f64| (v * 2000.0).round() / 2000.0;
        let key = format!("{},{};{},{}", q(from.lat), q(from.lng), q(to.lat), q(to.lng));
        if let Some((t, r)) = self.cache.lock().unwrap().map.get(&key) {
            if t.elapsed() < CACHE_TTL {
                return Ok(r.clone());
            }
        }
        let route = match &self.provider {
            Provider::Osrm { bases, profile } => {
                let mut last = String::from("kein OSRM-Server konfiguriert");
                let mut found = None;
                for base in bases {
                    match osrm(&self.http, base, profile, from, to).await {
                        Ok(r) => { found = Some(r); break; }
                        Err(e) => { eprintln!("Routing über {base} fehlgeschlagen: {e}"); last = e; }
                    }
                }
                found.ok_or(last)?
            }
        };
        let mut c = self.cache.lock().unwrap();
        if c.map.insert(key.clone(), (Instant::now(), route.clone())).is_none() {
            c.order.push_back(key);
        }
        while c.order.len() > c.max {
            if let Some(old) = c.order.pop_front() {
                c.map.remove(&old);
            }
        }
        Ok(route)
    }
}

#[derive(Deserialize)]
struct OsrmResponse {
    code: String,
    #[serde(default)]
    routes: Vec<OsrmRoute>,
}

#[derive(Deserialize)]
struct OsrmRoute {
    geometry: String,
    distance: f64,
    duration: f64,
    #[serde(default)]
    legs: Vec<OsrmLeg>,
}

#[derive(Deserialize)]
struct OsrmLeg {
    #[serde(default)]
    steps: Vec<OsrmStep>,
}

#[derive(Deserialize)]
struct OsrmStep {
    maneuver: OsrmManeuver,
    #[serde(default)]
    name: String,
    #[serde(default, rename = "ref")]
    road_ref: String,
}

#[derive(Deserialize)]
struct OsrmManeuver {
    location: [f64; 2],
    #[serde(rename = "type")]
    kind: String,
    modifier: Option<String>,
    exit: Option<u32>,
}

/// OSRM (Open Source Routing Machine). Standard: öffentlicher Demo-Server, Ersatz FOSSGIS
/// (routing.openstreetmap.de). Beide ohne API-Schlüssel. Eigenen Server über OSRM_URL setzen.
async fn osrm(http: &reqwest::Client, base: &str, profile: &str, from: LatLng, to: LatLng) -> Result<Route, String> {
    let url = format!(
        "{base}/route/v1/{profile}/{},{};{},{}?overview=simplified&geometries=polyline&steps=true",
        from.lng, from.lat, to.lng, to.lat
    );
    let res = http.get(url).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("OSRM {}", res.status()));
    }
    let data: OsrmResponse = res.json().await.map_err(|e| e.to_string())?;
    let r = data.routes.into_iter().next().filter(|_| data.code == "Ok").ok_or_else(|| format!("OSRM {}", data.code))?;
    let steps = r
        .legs
        .into_iter()
        .flat_map(|l| l.steps)
        // Abfahrt und reine Hinweise sind keine Manöver
        .filter(|s| s.maneuver.kind != "depart" && s.maneuver.kind != "notification")
        .map(|s| {
            let name = if s.name.is_empty() { s.road_ref } else { s.name };
            Step {
                lat: (s.maneuver.location[1] * 1e6).round() / 1e6,
                lng: (s.maneuver.location[0] * 1e6).round() / 1e6,
                t: s.maneuver.kind,
                m: s.maneuver.modifier,
                x: s.maneuver.exit,
                n: name.chars().take(40).collect(),
            }
        })
        .collect();
    Ok(Route { polyline: r.geometry, distance: r.distance.round() as u64, duration: r.duration.round() as u64, steps })
}
