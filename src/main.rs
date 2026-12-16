//! Friends Follow – ein einziges kleines Binary liefert API, Live-Stream und die PWA aus.

mod api;
mod config;
mod error;
mod group;
mod routing;
mod statics;

use std::io::{Read, Write};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::Request;
use axum::response::Response;

use crate::api::AppState;
use crate::config::Config;
use crate::group::Store;
use crate::statics::Statics;

#[tokio::main(flavor = "current_thread")] // ein Thread reicht locker und spart RAM/CPU
async fn main() {
    let cfg = Config::from_env();

    // `friends-follow healthcheck` für Docker (das Image hat keine Shell/kein wget)
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        std::process::exit(if healthcheck(cfg.port) { 0 } else { 1 });
    }

    let statics = Arc::new(Statics::load(&cfg.public_dir).unwrap_or_else(|e| {
        eprintln!("PUBLIC_DIR '{}' nicht lesbar: {e}", cfg.public_dir);
        std::process::exit(1);
    }));
    let store = Store::new(cfg.clone());
    let state = Arc::new(AppState {
        store: Arc::clone(&store),
        routes: routing::Router::new(&cfg),
        keepalive: Duration::from_millis(cfg.keepalive_ms),
    });

    // Aufräumen jede Minute
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            tick.tick().await;
            store.cleanup();
        }
    });

    let files = Arc::clone(&statics);
    let app = api::router()
        .fallback(move |req: Request| {
            let files = Arc::clone(&files);
            async move { files.serve(req.method(), req.uri().path(), req.headers()) as Response }
        })
        .with_state(state);

    let addr = format!("{}:{}", cfg.host, cfg.port);
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap_or_else(|e| {
        eprintln!("Kann {addr} nicht öffnen: {e}");
        std::process::exit(1);
    });
    println!("HowToNotLostYourFriends läuft auf http://{addr} ({} Dateien)", statics.len());

    // SSE-Verbindungen enden nie von selbst, darum bei SIGTERM/SIGINT sofort beenden.
    tokio::select! {
        r = axum::serve(listener, app) => { if let Err(e) = r { eprintln!("Serverfehler: {e}"); } }
        _ = shutdown_signal() => {}
    }
}

async fn shutdown_signal() {
    let ctrl_c = tokio::signal::ctrl_c();
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM");
        tokio::select! { _ = ctrl_c => {}, _ = term.recv() => {} }
    }
    #[cfg(not(unix))]
    let _ = ctrl_c.await;
}

fn healthcheck(port: u16) -> bool {
    let Ok(mut s) = std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(2)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
    if s.write_all(b"GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").is_err() {
        return false;
    }
    let mut buf = [0u8; 16];
    s.read(&mut buf).map(|n| buf[..n].starts_with(b"HTTP/1.1 200")).unwrap_or(false)
}
