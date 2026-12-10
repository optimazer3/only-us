use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::HeaderMap,
    response::Response,
    routing::get,
};
use chrono::{DateTime, Utc};
use serde::Serialize;
use tokio::sync::{Semaphore, broadcast};
use uuid::Uuid;

use crate::api::{ApiError, ApiResult, AppState, Auth};

const LEASE: Duration = Duration::from_secs(60);

#[derive(Clone, Serialize)]
struct Update {
    #[serde(rename = "type")]
    kind: &'static str,
    id: Uuid,
    occurred_at: DateTime<Utc>,
    entity_id: Option<Uuid>,
    version: Option<i32>,
    #[serde(skip)]
    audience: Option<Uuid>,
}

struct PresenceLease {
    user_id: Uuid,
    couple_id: Uuid,
    until: Instant,
}

#[derive(Clone)]
pub struct Realtime {
    sender: broadcast::Sender<(Uuid, Update)>,
    leases: Arc<Mutex<HashMap<Uuid, PresenceLease>>>,
    sockets: Arc<Semaphore>,
}

impl Realtime {
    pub fn new() -> Self {
        Self {
            sender: broadcast::channel(64).0,
            leases: Arc::new(Mutex::new(HashMap::new())),
            sockets: Arc::new(Semaphore::new(12)),
        }
    }

    pub fn change(
        &self,
        pair: Uuid,
        kind: &'static str,
        entity_id: Option<Uuid>,
        version: Option<i32>,
    ) {
        let _ = self.sender.send((
            pair,
            Update {
                kind,
                id: Uuid::new_v4(),
                occurred_at: Utc::now(),
                entity_id,
                version,
                audience: None,
            },
        ));
    }

    pub fn change_user(&self, pair: Uuid, user: Uuid, kind: &'static str) {
        let _ = self.sender.send((
            pair,
            Update {
                kind,
                id: Uuid::new_v4(),
                occurred_at: Utc::now(),
                entity_id: None,
                version: None,
                audience: Some(user),
            },
        ));
    }

    fn online(&self, user: Uuid) -> bool {
        let now = Instant::now();
        self.leases
            .lock()
            .expect("presence lock")
            .values()
            .any(|lease| lease.user_id == user && lease.until > now)
    }

    fn set_active(&self, connection: Uuid, auth: &Auth, active: bool) {
        let before = self.online(auth.user_id);
        {
            let mut leases = self.leases.lock().expect("presence lock");
            if active {
                leases.insert(
                    connection,
                    PresenceLease {
                        user_id: auth.user_id,
                        couple_id: auth.couple_id,
                        until: Instant::now() + LEASE,
                    },
                );
            } else {
                leases.remove(&connection);
            }
        }
        if before != self.online(auth.user_id) {
            self.change(auth.couple_id, "presence.changed", None, None);
        }
    }

    fn expire(&self) {
        let mut affected = Vec::new();
        self.leases
            .lock()
            .expect("presence lock")
            .retain(|_, lease| {
                let alive = lease.until > Instant::now();
                if !alive {
                    affected.push(lease.couple_id);
                }
                alive
            });
        for pair in affected {
            self.change(pair, "presence.changed", None, None);
        }
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/presence", get(presence))
        .route("/ws", get(upgrade))
}

#[derive(Serialize)]
pub struct Presence {
    online: bool,
    last_seen_at: Option<DateTime<Utc>>,
}

async fn presence(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Option<Presence>>> {
    Ok(Json(presence_snapshot(&state, &auth).await?))
}

pub async fn presence_snapshot(state: &AppState, auth: &Auth) -> ApiResult<Option<Presence>> {
    let partner = sqlx::query_as::<_, (Uuid, Option<DateTime<Utc>>)>(
        "SELECT u.id, u.last_seen_at FROM couple_members cm JOIN users u ON u.id=cm.user_id
         WHERE cm.couple_id=$1 AND cm.user_id<>$2",
    )
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .fetch_optional(&state.db)
    .await?;
    Ok(partner.map(|(user, last_seen_at)| Presence {
        online: state.realtime.online(user),
        last_seen_at,
    }))
}

async fn upgrade(
    State(state): State<AppState>,
    auth: Auth,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> ApiResult<Response> {
    state.check_origin(&headers)?;
    let permit = state
        .realtime
        .sockets
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::rate_limited())?;
    Ok(upgrade
        .max_frame_size(1024)
        .max_message_size(1024)
        .write_buffer_size(4096)
        .max_write_buffer_size(32 * 1024)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            handle_socket(socket, state, auth).await;
        }))
}

async fn session_valid(state: &AppState, auth: &Auth) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sessions s JOIN couple_members cm ON cm.user_id=s.user_id
         WHERE s.id=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND cm.couple_id=$2)",
    )
    .bind(auth.session_id)
    .bind(auth.couple_id)
    .fetch_one(&state.db)
    .await
    .unwrap_or(false)
}

async fn handle_socket(mut socket: WebSocket, state: AppState, auth: Auth) {
    let mut updates = state.realtime.sender.subscribe();
    let connection = Uuid::new_v4();
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    let mut last_beat: Option<Instant> = None;
    loop {
        tokio::select! {
            _ = tick.tick() => {
                state.realtime.expire();
                if !session_valid(&state, &auth).await { break; }
            }
            incoming = socket.recv() => {
                let Some(Ok(message)) = incoming else { break; };
                match message {
                    Message::Text(text) if text == "active" => {
                        if last_beat.is_some_and(|last| last.elapsed() < Duration::from_secs(2)) { continue; }
                        if !session_valid(&state, &auth).await { break; }
                        last_beat = Some(Instant::now());
                        if sqlx::query("UPDATE users SET last_seen_at=now() WHERE id=$1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '15 seconds')")
                            .bind(auth.user_id).execute(&state.db).await.is_err() { break; }
                        state.realtime.set_active(connection, &auth, true);
                    }
                    Message::Text(text) if text == "inactive" => {
                        state.realtime.set_active(connection, &auth, false);
                        last_beat = None;
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            update = updates.recv() => {
                let Ok((couple, update)) = update else { break; };
                if couple != auth.couple_id || update.audience.is_some_and(|user| user != auth.user_id) { continue; }
                if !session_valid(&state, &auth).await { break; }
                let Ok(payload) = serde_json::to_string(&update) else { break; };
                if !matches!(tokio::time::timeout(Duration::from_secs(3), socket.send(Message::Text(payload.into()))).await, Ok(Ok(()))) {
                    break;
                }
            }
        }
    }
    state.realtime.set_active(connection, &auth, false);
    let _ = tokio::time::timeout(Duration::from_secs(1), socket.send(Message::Close(None))).await;
}
