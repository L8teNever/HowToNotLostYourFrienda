//! Zentrale Konfiguration. Alles per Umgebungsvariable überschreibbar.
use std::env;

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub host: String,
    pub public_dir: String,
    pub max_lobbies: usize,
    pub max_members: usize,
    /// Offline-Mitglied wird danach entfernt (ms)
    pub member_timeout_ms: u64,
    /// Leere Lobby wird danach gelöscht (ms)
    pub lobby_timeout_ms: u64,
    /// Positionen werden pro Lobby gesammelt und gebündelt verschickt.
    /// Weniger Pakete = Funkmodul im Handy schläft öfter = weniger Akku.
    pub broadcast_interval_ms: u64,
    /// SSE-Keepalive (unter dem Idle-Timeout von Proxys/Cloudflare)
    pub keepalive_ms: u64,
    pub routing_provider: String,
    pub osrm_url: String,
    pub osrm_profile: String,
    pub route_cache_size: usize,
    pub route_timeout_ms: u64,
}

fn var<T: std::str::FromStr>(key: &str, default: T) -> T {
    env::var(key).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            port: var("PORT", 8080),
            host: var("HOST", "0.0.0.0".to_string()),
            public_dir: var("PUBLIC_DIR", "public".to_string()),
            max_lobbies: var("MAX_LOBBIES", 2000),
            max_members: var("MAX_MEMBERS", 100),
            member_timeout_ms: var("MEMBER_TIMEOUT_MS", 10 * 60_000),
            lobby_timeout_ms: var("LOBBY_TIMEOUT_MS", 60 * 60_000),
            broadcast_interval_ms: var("BROADCAST_INTERVAL_MS", 3000),
            keepalive_ms: var("KEEPALIVE_MS", 50_000),
            routing_provider: var("ROUTING_PROVIDER", "osrm".to_string()),
            osrm_url: var("OSRM_URL", "https://router.project-osrm.org".to_string())
                .trim_end_matches('/')
                .to_string(),
            osrm_profile: var("OSRM_PROFILE", "driving".to_string()),
            route_cache_size: var("ROUTE_CACHE_SIZE", 500),
            route_timeout_ms: var("ROUTE_TIMEOUT_MS", 8000),
        }
    }
}
