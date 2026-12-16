//! REST- und SSE-Endpunkte. Neue Endpunkte einfach in `router()` ergänzen.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{stream, Stream, StreamExt};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::json;
use tokio_stream::wrappers::BroadcastStream;

use crate::error::{ApiResult, HttpError};
use crate::lobby::{OnlineGuard, Store};
use crate::routing::{LatLng, Router as RouteService};

pub struct AppState {
    pub store: Arc<Store>,
    pub routes: RouteService,
    pub keepalive: Duration,
}

pub type Shared = Arc<AppState>;

pub fn router() -> Router<Shared> {
    Router::new()
        .route("/healthz", get(health))
        .route("/api/lobbies", post(create_lobby))
        .route("/api/lobbies/{code}", get(lobby_exists))
        .route("/api/lobbies/{code}/join", post(join))
        .route("/api/lobbies/{code}/pos", post(position))
        .route("/api/lobbies/{code}/leave", post(leave))
        .route("/api/lobbies/{code}/events", get(events))
        .route("/api/route", get(route))
}

// ---------- Helfer ----------

fn parse_json<T: DeserializeOwned>(body: &Bytes) -> ApiResult<T> {
    if body.len() > 2048 {
        return Err(HttpError::new(413, "Zu groß"));
    }
    serde_json::from_slice(body).map_err(|_| HttpError::new(400, "Ungültiges JSON"))
}

#[derive(Deserialize, Default)]
struct AuthQuery {
    m: Option<String>,
    t: Option<String>,
}

/// Mitglieds-Anmeldung aus Header "Authorization: Member <id>.<token>" oder Query m/t (für SSE).
fn member_auth(headers: &HeaderMap, q: &AuthQuery) -> (String, String) {
    if let Some(rest) = headers.get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Member ")) {
        let (id, token) = rest.split_once('.').unwrap_or((rest, ""));
        return (id.to_string(), token.to_string());
    }
    (q.m.clone().unwrap_or_default(), q.t.clone().unwrap_or_default())
}

fn no_content() -> Response {
    StatusCode::NO_CONTENT.into_response()
}

// ---------- Endpunkte ----------

async fn health(State(s): State<Shared>) -> Json<serde_json::Value> {
    Json(s.store.stats())
}

async fn create_lobby(State(s): State<Shared>) -> ApiResult<Response> {
    let code = s.store.create_lobby()?;
    Ok((StatusCode::CREATED, Json(json!({ "code": code }))).into_response())
}

async fn lobby_exists(State(s): State<Shared>, Path(code): Path<String>) -> ApiResult<Json<serde_json::Value>> {
    if !s.store.exists(&code) {
        return Err(HttpError::new(404, "Lobby nicht gefunden"));
    }
    Ok(Json(json!({ "code": code.to_ascii_uppercase() })))
}

#[derive(Deserialize)]
struct JoinBody {
    #[serde(default)]
    name: String,
    id: Option<String>,
    token: Option<String>,
}

async fn join(State(s): State<Shared>, Path(code): Path<String>, body: Bytes) -> ApiResult<Json<serde_json::Value>> {
    let b: JoinBody = parse_json(&body)?;
    let r = s.store.join(&code, &b.name, b.id.as_deref(), b.token.as_deref())?;
    Ok(Json(json!({ "id": r.id, "token": r.token, "member": r.member, "lobby": r.lobby })))
}

#[derive(Deserialize)]
struct PosBody {
    lat: f64,
    lng: f64,
    acc: Option<f64>,
    hdg: Option<f64>,
    spd: Option<f64>,
}

async fn position(
    State(s): State<Shared>,
    Path(code): Path<String>,
    Query(q): Query<AuthQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Response> {
    let (id, token) = member_auth(&headers, &q);
    let p: PosBody = parse_json(&body).map_err(|_| HttpError::new(400, "Ungültige Position"))?;
    s.store.update_position(&code, &id, &token, p.lat, p.lng, p.acc, p.hdg, p.spd)?;
    Ok(no_content())
}

async fn leave(State(s): State<Shared>, Path(code): Path<String>, Query(q): Query<AuthQuery>, headers: HeaderMap) -> ApiResult<Response> {
    let (id, token) = member_auth(&headers, &q);
    s.store.leave(&code, &id, &token)?;
    Ok(no_content())
}

/// Live-Stream (SSE). SSE statt WebSocket: läuft sauber durch Proxys/Cloudflare und der
/// Browser verbindet sich bei Abbruch selbst neu.
async fn events(
    State(s): State<Shared>,
    Path(code): Path<String>,
    Query(q): Query<AuthQuery>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let (id, token) = member_auth(&headers, &q);
    let (code, snapshot, rx) = s.store.connect(&code, &id, &token)?;
    // Guard lebt so lange wie der Stream; beim Schließen wird das Mitglied offline gemeldet.
    let guard = OnlineGuard { store: Arc::clone(&s.store), code, id };

    let first = SseEvent::default().retry(Duration::from_secs(5)).event("snapshot").data(snapshot.to_string());
    let live = BroadcastStream::new(rx).filter_map(|ev| async move {
        // Verpasste Nachrichten (Lagged) überspringen
        ev.ok().map(|e| SseEvent::default().event(e.0).data(e.1.clone()))
    });
    let stream = stream::once(async { first }).chain(live).map(move |e| {
        let _keep = &guard;
        Ok::<_, Infallible>(e)
    });

    let mut res = Sse::new(stream_box(stream)).keep_alive(KeepAlive::new().interval(s.keepalive).text("k")).into_response();
    let h = res.headers_mut();
    h.insert("cache-control", "no-store".parse().unwrap());
    h.insert("x-accel-buffering", "no".parse().unwrap());
    Ok(res)
}

fn stream_box<S>(s: S) -> std::pin::Pin<Box<dyn Stream<Item = Result<SseEvent, Infallible>> + Send>>
where
    S: Stream<Item = Result<SseEvent, Infallible>> + Send + 'static,
{
    Box::pin(s)
}

#[derive(Deserialize)]
struct RouteQuery {
    l: Option<String>,
    from: Option<String>,
    to: Option<String>,
    m: Option<String>,
    t: Option<String>,
}

/// Route berechnen: /api/route?l=CODE&from=lat,lng&to=lat,lng (nur für Lobby-Mitglieder)
async fn route(State(s): State<Shared>, Query(q): Query<RouteQuery>, headers: HeaderMap) -> ApiResult<Json<crate::routing::Route>> {
    let (id, token) = member_auth(&headers, &AuthQuery { m: q.m.clone(), t: q.t.clone() });
    s.store.check_auth(q.l.as_deref().unwrap_or(""), &id, &token)?;
    let parse = |v: &Option<String>| v.as_deref().and_then(LatLng::parse).ok_or_else(|| HttpError::new(400, "from/to fehlen"));
    let (from, to) = (parse(&q.from)?, parse(&q.to)?);
    s.routes.route(from, to).await.map(Json).map_err(|e| {
        eprintln!("Routing-Fehler: {e}");
        HttpError::new(502, "Routing nicht erreichbar")
    })
}
