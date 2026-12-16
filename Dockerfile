# --- Build: statisch gelinktes Rust-Binary (musl) ---
FROM rust:1-alpine AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
# Erst nur Abhängigkeiten bauen (Docker-Cache), dann den eigenen Code
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo build --release && rm -rf src
COPY src ./src
RUN touch src/main.rs && cargo build --release

# --- Laufzeit: nur Binary + PWA-Dateien, kein Betriebssystem (~6 MB) ---
FROM scratch
COPY --from=build /src/target/release/friends-follow /friends-follow
COPY public /public
ENV PUBLIC_DIR=/public PORT=8080
USER 65534:65534
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=3s --start-period=5s CMD ["/friends-follow", "healthcheck"]
ENTRYPOINT ["/friends-follow"]
