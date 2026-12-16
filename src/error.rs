//! Einheitliche Fehlerantwort: `{ "error": "..." }` mit passendem Statuscode.
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;

#[derive(Debug)]
pub struct HttpError(pub StatusCode, pub String);

impl HttpError {
    pub fn new(status: u16, msg: impl Into<String>) -> Self {
        Self(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), msg.into())
    }
}

impl IntoResponse for HttpError {
    fn into_response(self) -> Response {
        let mut res = (self.0, Json(serde_json::json!({ "error": self.1 }))).into_response();
        res.headers_mut().insert("cache-control", "no-store".parse().unwrap());
        res
    }
}

pub type ApiResult<T> = Result<T, HttpError>;
