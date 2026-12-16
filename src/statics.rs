//! Statische Dateien aus PUBLIC_DIR. Beim Start einmal in den RAM geladen, inkl. gzip- und
//! brotli-Variante. Die App ist klein, das spart Plattenzugriffe und CPU pro Anfrage.

use std::collections::HashMap;
use std::io::Write;
use std::path::Path;

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::Response;

struct File {
    mime: &'static str,
    raw: Bytes,
    gz: Option<Bytes>,
    br: Option<Bytes>,
    etag: String,
    cache: &'static str,
}

pub struct Statics {
    files: HashMap<String, File>,
}

fn mime(ext: &str) -> (&'static str, bool) {
    match ext {
        "html" => ("text/html; charset=utf-8", true),
        "js" => ("text/javascript; charset=utf-8", true),
        "css" => ("text/css; charset=utf-8", true),
        "json" => ("application/json", true),
        "webmanifest" => ("application/manifest+json", true),
        "svg" => ("image/svg+xml", true),
        "txt" => ("text/plain; charset=utf-8", true),
        "png" => ("image/png", false),
        "ico" => ("image/x-icon", false),
        _ => ("application/octet-stream", false),
    }
}

impl Statics {
    pub fn load(root: &str) -> std::io::Result<Self> {
        let mut files = HashMap::new();
        walk(Path::new(root), Path::new(root), &mut files)?;
        Ok(Self { files })
    }

    pub fn len(&self) -> usize {
        self.files.len()
    }

    pub fn serve(&self, method: &Method, path: &str, headers: &HeaderMap) -> Response {
        if method != Method::GET && method != Method::HEAD {
            return status(StatusCode::METHOD_NOT_ALLOWED);
        }
        let has_ext = path.rsplit('/').next().is_some_and(|last| last.contains('.'));
        let file = match self.files.get(path) {
            Some(f) => f,
            // SPA-Fallback: /l/CODE usw. bekommen die App
            None if !has_ext => match self.files.get("/index.html") {
                Some(f) => f,
                None => return status(StatusCode::NOT_FOUND),
            },
            None => return status(StatusCode::NOT_FOUND),
        };

        let builder = Response::builder()
            .header(header::CONTENT_TYPE, file.mime)
            .header(header::CACHE_CONTROL, file.cache)
            .header(header::ETAG, &file.etag)
            .header(header::VARY, "accept-encoding")
            .header("x-content-type-options", "nosniff");

        if headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(file.etag.as_str()) {
            return builder.status(StatusCode::NOT_MODIFIED).body(Body::empty()).unwrap();
        }
        let accept = headers.get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).unwrap_or("");
        let (body, enc) = match (&file.br, &file.gz) {
            (Some(br), _) if accept.contains("br") => (br, Some("br")),
            (_, Some(gz)) if accept.contains("gzip") => (gz, Some("gzip")),
            _ => (&file.raw, None),
        };
        let mut builder = builder.header(header::CONTENT_LENGTH, body.len());
        if let Some(enc) = enc {
            builder = builder.header(header::CONTENT_ENCODING, enc);
        }
        let body = if method == Method::HEAD { Body::empty() } else { Body::from(body.clone()) };
        builder.status(StatusCode::OK).body(body).unwrap()
    }
}

fn status(code: StatusCode) -> Response {
    Response::builder().status(code).body(Body::from(code.canonical_reason().unwrap_or(""))).unwrap()
}

fn walk(root: &Path, dir: &Path, files: &mut HashMap<String, File>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            walk(root, &path, files)?;
            continue;
        }
        let rel = path.strip_prefix(root).unwrap_or(&path);
        let url = format!("/{}", rel.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"));
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        let (mime, compress) = mime(ext);
        let raw = std::fs::read(&path)?;
        let gz = compress.then(|| {
            let mut e = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
            e.write_all(&raw).unwrap();
            Bytes::from(e.finish().unwrap())
        });
        let br = compress.then(|| {
            let mut out = Vec::new();
            {
                let mut w = brotli::CompressorWriter::new(&mut out, 4096, 11, 22);
                w.write_all(&raw).unwrap();
            }
            Bytes::from(out)
        });
        // Eigene Dateien immer per ETag prüfen (Antwort 304 ist winzig), sonst halten Browser
        // und Cloudflare alte Versionen fest. Nur Leaflet und Icons ändern sich nie -> lange cachen.
        let cache = if url.starts_with("/vendor/") || url.starts_with("/icons/") { "public, max-age=2592000" } else { "no-cache" };
        let etag = format!("\"{}\"", &sha1_smol::Sha1::from(&raw).digest().to_string()[..16]);
        files.insert(url, File { mime, raw: Bytes::from(raw), gz, br, etag, cache });
    }
    Ok(())
}
