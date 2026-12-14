use std::io::SeekFrom;

use axum::{
    Json, Router,
    body::Body,
    extract::{
        DefaultBodyLimit, Multipart, Path, Query, Request, State, multipart::MultipartError,
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
    routing::{get, post, put},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio::{
    fs::{self, File},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};
use tower_http::services::ServeFile;
use uuid::Uuid;

use crate::{
    api::{ApiError, ApiJson, ApiResult, AppState, Auth, Mutation},
    common::{pair_lock, partner, request_key, text},
    media::storage_error,
    notifications::pair_event,
};

const MAX_VIDEO: usize = 64 * 1024 * 1024;
const MESSAGE_FIELDS: &str =
    "c.id,c.author_id=$2 AS mine,c.body,c.media_id,m.kind AS media_kind,c.created_at,
     CASE WHEN q.id IS NOT NULL THEN jsonb_build_object('id',q.id,'mine',q.author_id=$2,
       'body',left(q.body,140),'media_kind',qm.kind) END AS reply,
     (SELECT reaction FROM chat_reactions WHERE message_id=c.id AND user_id=$2) AS my_reaction,
     (SELECT reaction FROM chat_reactions WHERE message_id=c.id AND user_id<>$2) AS partner_reaction";
const MESSAGE_SOURCE: &str = "chat_messages c LEFT JOIN media m ON m.id=c.media_id
    LEFT JOIN chat_messages q ON (q.couple_id,q.id)=(c.couple_id,c.reply_id)
    LEFT JOIN media qm ON qm.id=q.media_id";

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/chat/messages", get(list).post(send))
        .route("/chat/messages/{id}/reaction", put(react))
        .route(
            "/chat/videos",
            post(upload_video).layer(DefaultBodyLimit::max(MAX_VIDEO + 64 * 1024)),
        )
        .route("/chat/videos/{id}", get(video))
}

#[derive(sqlx::FromRow, Serialize)]
struct Message {
    id: Uuid,
    mine: bool,
    body: String,
    media_id: Option<Uuid>,
    media_kind: Option<String>,
    created_at: DateTime<Utc>,
    reply: Option<serde_json::Value>,
    my_reaction: Option<String>,
    partner_reaction: Option<String>,
}

#[derive(Deserialize)]
struct Page {
    before: Option<Uuid>,
}

#[derive(Deserialize)]
struct Input {
    body: String,
    media_id: Option<Uuid>,
    reply_id: Option<Uuid>,
}

async fn list(
    State(state): State<AppState>,
    auth: Auth,
    Query(page): Query<Page>,
) -> ApiResult<Json<Vec<Message>>> {
    let query = format!(
        "SELECT {MESSAGE_FIELDS} FROM {MESSAGE_SOURCE}
         WHERE c.couple_id=$1 AND ($3::uuid IS NULL OR c.sequence <
             (SELECT sequence FROM chat_messages WHERE id=$3 AND couple_id=$1))
         ORDER BY c.sequence DESC LIMIT 30"
    );
    let messages = sqlx::query_as(&query)
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .bind(page.before)
        .fetch_all(&state.db)
        .await?;
    Ok(Json(messages))
}

async fn send(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    headers: HeaderMap,
    ApiJson(input): ApiJson<Input>,
) -> ApiResult<Json<Message>> {
    let id = request_key(&headers)?;
    let body = text(&input.body, 4000, input.media_id.is_none())?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let query = format!(
        "SELECT {MESSAGE_FIELDS} FROM {MESSAGE_SOURCE}
         WHERE c.couple_id=$1 AND c.author_id=$2 AND c.id=$3"
    );
    if let Some(message) = sqlx::query_as(&query)
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
    {
        return Ok(Json(message));
    }

    let recipient: Uuid =
        sqlx::query_scalar("SELECT user_id FROM couple_members WHERE couple_id=$1 AND user_id<>$2")
            .bind(auth.couple_id)
            .bind(auth.user_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| ApiError::conflict("Сначала подключите партнёра"))?;
    if let Some(media_id) = input.media_id {
        let available: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM media m
             WHERE m.id=$1 AND m.couple_id=$2 AND m.owner_id=$3 AND m.purge_at IS NULL
             AND NOT EXISTS(SELECT 1 FROM chat_messages c WHERE c.media_id=m.id)
             AND NOT EXISTS(SELECT 1 FROM memory_media mm WHERE mm.media_id=m.id)
             AND NOT EXISTS(SELECT 1 FROM users u WHERE u.avatar_media_id=m.id))",
        )
        .bind(media_id)
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .fetch_one(&mut *tx)
        .await?;
        if !available {
            return Err(ApiError::not_found());
        }
    }
    if let Some(reply) = input.reply_id {
        require_message(&mut tx, &auth, reply).await?;
    }
    let inserted = sqlx::query(
        "INSERT INTO chat_messages (id,couple_id,author_id,recipient_id,body,media_id,reply_id) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(id)
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .bind(recipient)
    .bind(body)
    .bind(input.media_id)
    .bind(input.reply_id)
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() == 0 {
        return Err(ApiError::not_found());
    }
    pair_event(&mut tx, &auth, recipient, "chat", id).await?;
    let message = sqlx::query_as(&query)
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "chat.updated", Some(id), None);
    Ok(Json(message))
}

async fn require_message(db: &mut sqlx::PgConnection, auth: &Auth, id: Uuid) -> ApiResult<()> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE couple_id=$1 AND id=$2)",
    )
    .bind(auth.couple_id)
    .bind(id)
    .fetch_one(db)
    .await?;
    if !exists {
        return Err(ApiError::not_found());
    }
    Ok(())
}

#[derive(Deserialize)]
struct ReactionInput {
    reaction: Option<String>,
}

async fn react(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
    ApiJson(input): ApiJson<ReactionInput>,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    require_message(&mut tx, &auth, id).await?;
    if let Some(reaction) = input.reaction {
        if !matches!(
            reaction.as_str(),
            "heart" | "love" | "hands" | "touched" | "sparkle"
        ) {
            return Err(ApiError::invalid("Выберите реакцию"));
        }
        sqlx::query(
            "INSERT INTO chat_reactions(couple_id,message_id,user_id,reaction) VALUES($1,$2,$3,$4)
            ON CONFLICT(message_id,user_id) DO UPDATE SET reaction=excluded.reaction",
        )
        .bind(auth.couple_id)
        .bind(id)
        .bind(auth.user_id)
        .bind(reaction)
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query(
            "DELETE FROM chat_reactions WHERE couple_id=$1 AND message_id=$2 AND user_id=$3",
        )
        .bind(auth.couple_id)
        .bind(id)
        .bind(auth.user_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "chat.reaction", Some(id), None);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
struct Upload {
    id: Uuid,
}

fn video_size_error() -> ApiError {
    ApiError::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        "BODY_TOO_LARGE",
        "Размер видео — до 64 МБ",
    )
}

fn read_error(error: MultipartError) -> ApiError {
    if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
        video_size_error()
    } else {
        ApiError::invalid("Загрузка видео прервалась")
    }
}

async fn upload_video(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    mut multipart: Multipart,
) -> ApiResult<Json<Upload>> {
    partner(&state.db, auth.couple_id, auth.user_id).await?;
    let _permit = state
        .media
        .video_slots
        .try_acquire()
        .map_err(|_| ApiError::rate_limited())?;
    let id = Uuid::new_v4();
    let pending = state.media.root.join(format!(".pending-{id}"));
    let directory = state.media.directory(id);
    fs::create_dir_all(&*state.media.root)
        .await
        .map_err(storage_error)?;
    fs::create_dir(&pending).await.map_err(storage_error)?;

    let result = async {
        let (kind, size) = write_video(&mut multipart, &pending.join("upload")).await?;
        fs::rename(
            pending.join("upload"),
            pending.join(format!("video.{kind}")),
        )
        .await
        .map_err(storage_error)?;
        let mut tx = state.db.begin().await?;
        pair_lock(&mut tx, auth.couple_id).await?;
        sqlx::query("INSERT INTO media (id,couple_id,owner_id,bytes,kind) VALUES ($1,$2,$3,$4,$5)")
            .bind(id)
            .bind(auth.couple_id)
            .bind(auth.user_id)
            .bind(size as i64)
            .bind(kind)
            .execute(&mut *tx)
            .await?;
        fs::rename(&pending, &directory)
            .await
            .map_err(storage_error)?;
        tx.commit().await?;
        Ok(Json(Upload { id }))
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_dir_all(&pending).await;
    }
    result
}

async fn write_video(
    multipart: &mut Multipart,
    path: &std::path::Path,
) -> ApiResult<(&'static str, usize)> {
    let mut part = multipart
        .next_field()
        .await
        .map_err(read_error)?
        .filter(|part| part.name() == Some("video"))
        .ok_or_else(|| ApiError::invalid("Выберите видео"))?;
    let mut file = File::create(path).await.map_err(storage_error)?;
    let mut size = 0;
    while let Some(bytes) = part.chunk().await.map_err(read_error)? {
        size += bytes.len();
        if size > MAX_VIDEO {
            return Err(video_size_error());
        }
        file.write_all(&bytes).await.map_err(storage_error)?;
    }
    drop(part);
    if multipart.next_field().await.map_err(read_error)?.is_some() {
        return Err(ApiError::invalid("Загружайте по одному видео"));
    }
    file.sync_all().await.map_err(storage_error)?;
    drop(file);
    let mut file = File::open(path).await.map_err(storage_error)?;
    let kind = detect_video(&mut file, size)
        .await
        .map_err(storage_error)?
        .ok_or_else(|| ApiError::invalid("Выберите видео в формате MP4, MOV или WebM"))?;
    Ok((kind, size))
}

async fn detect_video(file: &mut File, size: usize) -> std::io::Result<Option<&'static str>> {
    let mut prefix = vec![0; size.min(4096)];
    file.read_exact(&mut prefix).await?;
    if prefix.starts_with(&[0x1a, 0x45, 0xdf, 0xa3])
        && prefix.windows(7).any(|bytes| bytes == b"\x42\x82\x84webm")
        && prefix.windows(4).any(|bytes| bytes == b"\x18\x53\x80\x67")
    {
        return Ok(Some("webm"));
    }
    if prefix.len() < 16 || &prefix[4..8] != b"ftyp" {
        return Ok(None);
    }
    let kind = match &prefix[8..12] {
        b"qt  " => "mov",
        b"isom" | b"iso2" | b"iso4" | b"iso5" | b"iso6" | b"mp41" | b"mp42" | b"avc1" | b"M4V "
        | b"dash" | b"msdh" | b"MSNV" => "mp4",
        _ => return Ok(None),
    };

    let mut position = 0;
    let mut has_moov = false;
    let mut has_mdat = false;
    for _ in 0..512 {
        let remaining = size as u64 - position;
        if remaining < 8 {
            break;
        }
        file.seek(SeekFrom::Start(position)).await?;
        let length = file.read_u32().await?;
        let mut name = [0; 4];
        file.read_exact(&mut name).await?;
        let (length, header_size) = match length {
            0 => (remaining, 8),
            1 if remaining >= 16 => (file.read_u64().await?, 16),
            n => (u64::from(n), 8),
        };
        if length < header_size || length > remaining {
            break;
        }
        has_moov |= &name == b"moov" && length > header_size;
        has_mdat |= &name == b"mdat" && length > header_size;
        if has_moov && has_mdat {
            return Ok(Some(kind));
        }
        position += length;
    }
    Ok(None)
}

async fn video(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<Uuid>,
    request: Request,
) -> ApiResult<Response> {
    let kind: String = sqlx::query_scalar(
        "SELECT m.kind FROM media m WHERE m.id=$1 AND m.couple_id=$2
         AND m.purge_at IS NULL AND m.kind<>'photo'
         AND (m.owner_id=$3 OR EXISTS(SELECT 1 FROM chat_messages c WHERE c.media_id=m.id))",
    )
    .bind(id)
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(ApiError::not_found)?;
    let mime = match kind.as_str() {
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        _ => return Err(ApiError::not_found()),
    };
    let mut file = ServeFile::new(state.media.directory(id).join(format!("video.{kind}")));
    let mut response = file
        .try_call(request)
        .await
        .map_err(storage_error)?
        .map(Body::new);
    if response.status().is_success() {
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    }
    Ok(response)
}
