FROM node:22-bookworm-slim AS frontend
WORKDIR /build
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/index.html frontend/tsconfig.json frontend/vite.config.ts frontend/service-worker.js ./
COPY frontend/src ./src
COPY frontend/public ./public
RUN npm run build

FROM rust:1.100.1-slim-bookworm AS backend
WORKDIR /build
RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
COPY backend/Cargo.toml backend/Cargo.lock backend/rust-toolchain.toml ./
COPY backend/src ./src
COPY backend/migrations ./migrations
RUN cargo build --locked --release

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN install -d -o 10001 -g 10001 -m 700 /app/media /app/push-egress
COPY --from=backend /build/target/release/only-us /usr/local/bin/only-us
COPY --from=frontend /build/dist /app/web
ENV BIND_ADDR=0.0.0.0:3000 STATIC_DIR=/app/web MEDIA_DIR=/app/media
EXPOSE 3000
USER 10001:10001
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
    CMD ["curl", "-fsS", "--max-time", "2", "http://127.0.0.1:3000/healthz"]
ENTRYPOINT ["/usr/local/bin/only-us"]
CMD ["serve"]
