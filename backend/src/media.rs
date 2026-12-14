use std::{io::Cursor, path::PathBuf, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Multipart, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    routing::{get, post, put},
};
use chrono::{DateTime, NaiveDate, Utc};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, codecs::jpeg::JpegEncoder};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
use tokio::{fs, sync::Semaphore};
use uuid::Uuid;

use crate::{
    api::{ApiError, ApiJson, ApiResult, AppState, Auth, Mutation},
    common::{pair_lock, request_key, text},
    notifications::pair_event,
    plans::Version,
};

const MAX_UPLOAD: usize = 15 * 1024 * 1024;
const CARD_EDGE: u32 = 1280;
const CARD_FILE: &str = "preview-card.jpg";

#[derive(Clone)]
pub struct MediaStore {
    pub(crate) root: Arc<PathBuf>,
    decode_slots: Arc<Semaphore>,
    preview_slots: Arc<Semaphore>,
    pub(crate) video_slots: Arc<Semaphore>,
}

impl MediaStore {
    pub fn from_env() -> Self {
        Self {
            root: Arc::new(
                std::env::var_os("MEDIA_DIR")
                    .map_or_else(|| PathBuf::from(".local/media"), PathBuf::from),
            ),
            decode_slots: Arc::new(Semaphore::new(1)),
            preview_slots: Arc::new(Semaphore::new(1)),
            video_slots: Arc::new(Semaphore::new(2)),
        }
    }

    pub(crate) fn directory(&self, id: Uuid) -> PathBuf {
        self.root.join(id.to_string())
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .merge(crate::memory_comments::routes())
        .route(
            "/media",
            post(upload).layer(DefaultBodyLimit::max(MAX_UPLOAD + 64 * 1024)),
        )
        .route("/media/{id}", get(original).delete(delete_upload))
        .route("/media/{id}/thumb", get(thumbnail))
        .route("/media/{id}/preview", get(preview))
        .route("/me/avatar", put(avatar))
        .route("/memories", get(memories).post(create_memory))
        .route("/memories/{id}/reaction", put(react_to_memory))
        .route(
            "/memories/{id}",
            get(memory).patch(update_memory).delete(delete_memory),
        )
}

#[derive(Serialize)]
struct Upload {
    id: Uuid,
    width: u32,
    height: u32,
}

fn size_error() -> ApiError {
    ApiError::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        "BODY_TOO_LARGE",
        "Фотография превышает 15 МБ",
    )
}

struct Encoded {
    image: Vec<u8>,
    thumb: Vec<u8>,
    card: Option<Vec<u8>>,
    width: u32,
    height: u32,
}

fn encode_image(bytes: Vec<u8>, full_size: bool) -> ApiResult<Encoded> {
    let unsupported = || {
        ApiError::invalid(
            "Выберите фотографию JPEG, PNG или WebP. Для HEIC экспортируйте фото как JPEG.",
        )
    };
    let invalid = || ApiError::invalid("Не удалось прочитать фотографию");
    let format = image::guess_format(&bytes).map_err(|_| unsupported())?;
    if !matches!(
        format,
        ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP
    ) {
        return Err(unsupported());
    }
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(12_000);
    limits.max_image_height = Some(12_000);
    limits.max_alloc = Some(160 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|_| invalid())?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > 25_000_000 {
        return Err(ApiError::invalid("Разрешение фотографии превышает 25 Мп"));
    }
    let orientation = decoder.orientation().map_err(|_| invalid())?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| invalid())?;
    image.apply_orientation(orientation);
    if !full_size && (image.width() > 2048 || image.height() > 2048) {
        image = image.resize(2048, 2048, image::imageops::FilterType::Lanczos3);
    }
    let card = if !full_size && image.width().max(image.height()) > CARD_EDGE {
        Some(encode_preview(&image, CARD_EDGE).map_err(|_| invalid())?)
    } else {
        None
    };
    let thumb = image.thumbnail(400, 400).into_rgb8();
    let image = image.into_rgb8();
    let mut encoded = Encoded {
        width: image.width(),
        height: image.height(),
        image: Vec::new(),
        thumb: Vec::new(),
        card,
    };
    JpegEncoder::new_with_quality(&mut encoded.image, 86)
        .encode_image(&image)
        .map_err(|_| invalid())?;
    JpegEncoder::new_with_quality(&mut encoded.thumb, 80)
        .encode_image(&thumb)
        .map_err(|_| invalid())?;
    Ok(encoded)
}

fn encode_preview(image: &DynamicImage, edge: u32) -> image::ImageResult<Vec<u8>> {
    let resized = image
        .resize(edge, edge, image::imageops::FilterType::Lanczos3)
        .into_rgb8();
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 88).encode_image(&resized)?;
    Ok(bytes)
}

#[derive(Deserialize)]
struct UploadOptions {
    #[serde(default)]
    full_size: bool,
}

pub(crate) fn storage_error(error: std::io::Error) -> ApiError {
    if error.kind() == std::io::ErrorKind::StorageFull {
        ApiError::new(
            StatusCode::INSUFFICIENT_STORAGE,
            "STORAGE_FULL",
            "На сервере закончилось место",
        )
    } else {
        ApiError::internal()
    }
}

async fn upload(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Query(options): Query<UploadOptions>,
    mut multipart: Multipart,
) -> ApiResult<Json<Upload>> {
    let permit = state
        .media
        .decode_slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::rate_limited())?;
    let mut field = multipart
        .next_field()
        .await
        .map_err(|error| {
            if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                size_error()
            } else {
                ApiError::invalid("Не удалось получить фотографию")
            }
        })?
        .filter(|part| part.name() == Some("photo"))
        .ok_or_else(|| ApiError::invalid("Выберите фотографию"))?;
    let mut bytes = Vec::new();
    while let Some(chunk) = field.chunk().await.map_err(|error| {
        if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
            size_error()
        } else {
            ApiError::invalid("Загрузка прервалась")
        }
    })? {
        if bytes.len() + chunk.len() > MAX_UPLOAD {
            return Err(size_error());
        }
        bytes.extend_from_slice(&chunk);
    }
    drop(field);
    if multipart
        .next_field()
        .await
        .map_err(|_| size_error())?
        .is_some()
    {
        return Err(ApiError::invalid("Загружайте по одной фотографии"));
    }
    let encoded = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        encode_image(bytes, options.full_size)
    })
    .await
    .map_err(|_| ApiError::internal())??;

    let id = Uuid::new_v4();
    let total = (encoded.image.len()
        + encoded.thumb.len()
        + encoded.card.as_ref().map_or(0, Vec::len)) as i64;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    fs::create_dir_all(&*state.media.root)
        .await
        .map_err(storage_error)?;
    let pending = state.media.root.join(format!(".pending-{id}"));
    fs::create_dir(&pending).await.map_err(storage_error)?;
    let written = async {
        fs::write(pending.join("image.jpg"), &encoded.image).await?;
        fs::write(pending.join("thumb.jpg"), &encoded.thumb).await?;
        if let Some(card) = &encoded.card {
            fs::write(pending.join(CARD_FILE), card).await?;
        }
        fs::rename(&pending, state.media.directory(id)).await
    }
    .await;
    if let Err(error) = written {
        let _ = fs::remove_dir_all(&pending).await;
        return Err(storage_error(error));
    }
    sqlx::query(
        "INSERT INTO media (id,couple_id,owner_id,bytes,width,height) VALUES ($1,$2,$3,$4,$5,$6)",
    )
    .bind(id)
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .bind(total)
    .bind(encoded.width as i32)
    .bind(encoded.height as i32)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(Upload {
        id,
        width: encoded.width,
        height: encoded.height,
    }))
}

async fn original(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<Uuid>,
) -> ApiResult<([(header::HeaderName, &'static str); 1], Vec<u8>)> {
    visible_media(&state, &auth, id).await?;
    let bytes = fs::read(state.media.directory(id).join("image.jpg"))
        .await
        .map_err(photo_read_error)?;
    Ok(([(header::CONTENT_TYPE, "image/jpeg")], bytes))
}

async fn thumbnail(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<Uuid>,
) -> ApiResult<([(header::HeaderName, &'static str); 1], Vec<u8>)> {
    let (width, height) = visible_media(&state, &auth, id).await?;
    let bytes = fs::read(state.media.directory(id).join("thumb.jpg"))
        .await
        .map_err(photo_read_error)?;
    let bytes = restore_thumbnail_proportions(bytes, width as u32, height as u32).await?;
    Ok(([(header::CONTENT_TYPE, "image/jpeg")], bytes))
}

async fn restore_thumbnail_proportions(
    bytes: Vec<u8>,
    width: u32,
    height: u32,
) -> ApiResult<Vec<u8>> {
    let edge = width.max(height);
    let target = (
        ((400 * width + edge / 2) / edge).max(1),
        ((400 * height + edge / 2) / edge).max(1),
    );
    if target == (400, 400) {
        return Ok(bytes);
    }
    let dimensions = ImageReader::with_format(Cursor::new(&bytes), ImageFormat::Jpeg)
        .into_dimensions()
        .map_err(|_| ApiError::internal())?;
    if dimensions != (400, 400) {
        return Ok(bytes);
    }
    // Older releases resized thumbnail pixels to a square. Correct the existing small JPEG,
    // without waiting for the original or the full-size preview.
    tokio::task::spawn_blocking(move || {
        let thumb = image::load_from_memory_with_format(&bytes, ImageFormat::Jpeg)
            .map_err(|_| ApiError::internal())?
            .resize_exact(target.0, target.1, image::imageops::FilterType::Triangle)
            .into_rgb8();
        let mut corrected = Vec::new();
        JpegEncoder::new_with_quality(&mut corrected, 83)
            .encode_image(&thumb)
            .map_err(|_| ApiError::internal())?;
        Ok(corrected)
    })
    .await
    .map_err(|_| ApiError::internal())?
}

#[cfg(test)]
#[tokio::test]
async fn old_square_thumbnail_retains_the_original_aspect() {
    let thumb = image::RgbImage::new(400, 400);
    let mut bytes = Vec::new();
    JpegEncoder::new(&mut bytes).encode_image(&thumb).unwrap();
    let corrected = restore_thumbnail_proportions(bytes, 800, 1600)
        .await
        .unwrap();
    let image = image::load_from_memory(&corrected).unwrap();
    assert_eq!((image.width(), image.height()), (200, 400));
}

async fn visible_media(state: &AppState, auth: &Auth, id: Uuid) -> ApiResult<(i32, i32)> {
    sqlx::query_as(
        "SELECT width,height FROM media m WHERE m.id=$1 AND m.couple_id=$2 AND m.purge_at IS NULL AND m.kind='photo'
         AND (m.owner_id=$3 OR EXISTS(SELECT 1 FROM memory_media mm WHERE mm.media_id=m.id)
            OR EXISTS(SELECT 1 FROM chat_messages c WHERE c.media_id=m.id)
            OR EXISTS(SELECT 1 FROM users u WHERE u.id=m.owner_id AND u.avatar_media_id=m.id))",
    )
    .bind(id)
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(ApiError::not_found)
}

fn photo_read_error(error: std::io::Error) -> ApiError {
    if error.kind() == std::io::ErrorKind::NotFound {
        ApiError::not_found()
    } else {
        ApiError::internal()
    }
}

#[derive(Deserialize)]
struct PreviewOptions {
    #[serde(default)]
    small: bool,
}

async fn preview(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<Uuid>,
    Query(options): Query<PreviewOptions>,
) -> ApiResult<([(header::HeaderName, &'static str); 1], Vec<u8>)> {
    let (width, height) = visible_media(&state, &auth, id).await?;
    let directory = state.media.directory(id);
    let (filename, edge) = if options.small {
        ("preview-small.jpg", 320)
    } else {
        (CARD_FILE, CARD_EDGE)
    };
    if width.max(height) <= edge as i32 {
        let bytes = fs::read(directory.join("image.jpg"))
            .await
            .map_err(photo_read_error)?;
        return Ok(([(header::CONTENT_TYPE, "image/jpeg")], bytes));
    }
    let cached = directory.join(filename);
    if let Ok(bytes) = fs::read(&cached).await {
        return Ok(([(header::CONTENT_TYPE, "image/jpeg")], bytes));
    }

    let permit = state
        .media
        .preview_slots
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| ApiError::internal())?;
    // Another request may have prepared this preview while this request waited.
    visible_media(&state, &auth, id).await?;
    if let Ok(bytes) = fs::read(&cached).await {
        return Ok(([(header::CONTENT_TYPE, "image/jpeg")], bytes));
    }
    let source = fs::read(directory.join("image.jpg"))
        .await
        .map_err(photo_read_error)?;
    let (bytes, _permit) = tokio::task::spawn_blocking(move || {
        let image = image::load_from_memory_with_format(&source, ImageFormat::Jpeg)
            .map_err(|_| ApiError::internal())?;
        let bytes = encode_preview(&image, edge).map_err(|_| ApiError::internal())?;
        Ok::<_, ApiError>((bytes, permit))
    })
    .await
    .map_err(|_| ApiError::internal())??;

    let pending = directory.join(format!(".preview-{}.tmp", Uuid::new_v4()));
    let stored = async {
        fs::write(&pending, &bytes).await?;
        fs::rename(&pending, &cached).await
    }
    .await;
    if stored.is_err() {
        let _ = fs::remove_file(&pending).await;
    }
    Ok(([(header::CONTENT_TYPE, "image/jpeg")], bytes))
}

async fn delete_upload(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    if !mark_unused(&mut tx, &auth, id).await? {
        return Err(ApiError::not_found());
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn mark_unused(db: &mut PgConnection, auth: &Auth, id: Uuid) -> ApiResult<bool> {
    Ok(sqlx::query(
        "UPDATE media m SET purge_at=now() WHERE m.id=$1 AND m.couple_id=$2 AND m.owner_id=$3
         AND m.purge_at IS NULL AND NOT EXISTS(SELECT 1 FROM memory_media mm WHERE mm.media_id=m.id)
         AND NOT EXISTS(SELECT 1 FROM users u WHERE u.avatar_media_id=m.id)
         AND NOT EXISTS(SELECT 1 FROM chat_messages c WHERE c.media_id=m.id)",
    )
    .bind(id)
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .execute(db)
    .await?
    .rows_affected()
        != 0)
}

#[derive(Deserialize)]
struct AvatarInput {
    media_id: Option<Uuid>,
}

async fn avatar(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<AvatarInput>,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let old: Option<Uuid> = sqlx::query_scalar("SELECT avatar_media_id FROM users WHERE id=$1")
        .bind(auth.user_id)
        .fetch_one(&mut *tx)
        .await?;
    if let Some(id) = input.media_id {
        let allowed: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM media m WHERE m.id=$1 AND m.couple_id=$2 AND m.owner_id=$3
             AND m.kind='photo' AND m.purge_at IS NULL
             AND NOT EXISTS(SELECT 1 FROM memory_media mm WHERE mm.media_id=m.id)
             AND NOT EXISTS(SELECT 1 FROM chat_messages c WHERE c.media_id=m.id))",
        )
        .bind(id)
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .fetch_one(&mut *tx)
        .await?;
        if !allowed {
            return Err(ApiError::not_found());
        }
    }
    sqlx::query("UPDATE users SET avatar_media_id=$2 WHERE id=$1")
        .bind(auth.user_id)
        .bind(input.media_id)
        .execute(&mut *tx)
        .await?;
    if let Some(id) = old.filter(|id| Some(*id) != input.media_id) {
        mark_unused(&mut tx, &auth, id).await?;
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "profile.updated", None, None);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(sqlx::FromRow, Serialize)]
pub struct Memory {
    id: Uuid,
    title: String,
    body: String,
    event_date: NaiveDate,
    version: i32,
    owned: bool,
    photos: Vec<Uuid>,
    #[sqlx(flatten)]
    reactions: MemoryReactions,
    created_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow, Serialize)]
struct MemoryReactions {
    #[serde(rename = "mine")]
    reaction_mine: Option<String>,
    #[serde(rename = "partner")]
    reaction_partner: Option<String>,
}

#[derive(Deserialize)]
struct ReactionInput {
    reaction: Option<String>,
}

#[derive(Deserialize)]
struct MemoryInput {
    title: String,
    #[serde(default)]
    body: String,
    event_date: NaiveDate,
    #[serde(default)]
    photos: Vec<Uuid>,
    version: Option<i32>,
}

impl MemoryInput {
    fn validated(mut self) -> ApiResult<Self> {
        self.title = text(&self.title, 120, true)?;
        self.body = text(&self.body, 4000, false)?;
        if self.photos.len() > 6 {
            return Err(ApiError::invalid(
                "К одному моменту можно добавить до шести фотографий",
            ));
        }
        if self
            .photos
            .iter()
            .enumerate()
            .any(|(i, id)| self.photos[..i].contains(id))
        {
            return Err(ApiError::invalid("Одна фотография выбрана несколько раз"));
        }
        Ok(self)
    }
}

const MEMORY_COLUMNS: &str = "m.id, m.title, m.body, m.event_date, m.version, m.created_at,
    m.author_id=$2 AS owned, ARRAY(SELECT mm.media_id FROM memory_media mm WHERE mm.memory_id=m.id ORDER BY mm.sort_order) AS photos,
    (SELECT r.reaction FROM memory_reactions r WHERE r.memory_id=m.id AND r.user_id=$2) AS reaction_mine,
    (SELECT r.reaction FROM memory_reactions r WHERE r.memory_id=m.id AND r.user_id<>$2) AS reaction_partner";

#[derive(Deserialize)]
struct MemoryPage {
    before: Option<Uuid>,
    limit: Option<i64>,
}

async fn memories(
    State(state): State<AppState>,
    auth: Auth,
    Query(page): Query<MemoryPage>,
) -> ApiResult<Json<Vec<Memory>>> {
    let query = format!("SELECT {MEMORY_COLUMNS} FROM memories m WHERE m.couple_id=$1
        AND ($3::uuid IS NULL OR (m.event_date,m.created_at,m.id) < (SELECT event_date,created_at,id FROM memories WHERE couple_id=$1 AND id=$3))
        ORDER BY m.event_date DESC,m.created_at DESC,m.id DESC LIMIT $4");
    Ok(Json(
        sqlx::query_as(&query)
            .bind(auth.couple_id)
            .bind(auth.user_id)
            .bind(page.before)
            .bind(page.limit.unwrap_or(20).clamp(1, 20))
            .fetch_all(&state.db)
            .await?,
    ))
}

async fn memory(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Memory>> {
    let mut db = state.db.acquire().await?;
    Ok(Json(memory_row(&mut db, &auth, id).await?))
}

async fn react_to_memory(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
    ApiJson(input): ApiJson<ReactionInput>,
) -> ApiResult<Json<MemoryReactions>> {
    let reaction = input.reaction.as_deref();
    if !matches!(
        reaction,
        None | Some("heart" | "love" | "hands" | "touched" | "sparkle")
    ) {
        return Err(ApiError::invalid("Выберите реакцию из списка"));
    }
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let allowed: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM memories WHERE id=$1 AND couple_id=$2)")
            .bind(id)
            .bind(auth.couple_id)
            .fetch_one(&mut *tx)
            .await?;
    if !allowed {
        return Err(ApiError::not_found());
    }
    let changed = if let Some(reaction) = reaction {
        sqlx::query(
            "INSERT INTO memory_reactions(memory_id,couple_id,user_id,reaction) VALUES ($1,$2,$3,$4)
             ON CONFLICT (memory_id,user_id) DO UPDATE SET reaction=EXCLUDED.reaction
             WHERE memory_reactions.reaction IS DISTINCT FROM EXCLUDED.reaction",
        )
        .bind(id).bind(auth.couple_id).bind(auth.user_id).bind(reaction)
        .execute(&mut *tx).await?
    } else {
        sqlx::query(
            "DELETE FROM memory_reactions WHERE memory_id=$1 AND couple_id=$2 AND user_id=$3",
        )
        .bind(id)
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .execute(&mut *tx)
        .await?
    };
    let result = memory_row(&mut tx, &auth, id).await?;
    tx.commit().await?;
    if changed.rows_affected() != 0 {
        state
            .realtime
            .change(auth.couple_id, "memory.updated", Some(id), None);
    }
    Ok(Json(result.reactions))
}

async fn memory_row(db: &mut PgConnection, auth: &Auth, id: Uuid) -> ApiResult<Memory> {
    let query = format!("SELECT {MEMORY_COLUMNS} FROM memories m WHERE m.couple_id=$1 AND m.id=$3");
    sqlx::query_as(&query)
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or_else(ApiError::not_found)
}

async fn attach(db: &mut PgConnection, auth: &Auth, entry: Uuid, photos: &[Uuid]) -> ApiResult<()> {
    for (order, id) in photos.iter().enumerate() {
        let attached = sqlx::query(
            "INSERT INTO memory_media (memory_id,media_id,couple_id,owner_id,sort_order)
             SELECT $1,id,couple_id,owner_id,$5 FROM media m WHERE id=$2 AND couple_id=$3 AND owner_id=$4
             AND m.kind='photo' AND purge_at IS NULL AND NOT EXISTS(SELECT 1 FROM users WHERE avatar_media_id=m.id)
             AND NOT EXISTS(SELECT 1 FROM chat_messages c WHERE c.media_id=m.id)
             ON CONFLICT (media_id) DO NOTHING"
        ).bind(entry).bind(id).bind(auth.couple_id).bind(auth.user_id).bind(order as i16)
          .execute(&mut *db).await?;
        if attached.rows_affected() != 1 {
            return Err(ApiError::invalid(
                "Фотография недоступна или уже добавлена в другой момент",
            ));
        }
    }
    Ok(())
}

async fn create_memory(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    headers: HeaderMap,
    ApiJson(input): ApiJson<MemoryInput>,
) -> ApiResult<Json<Memory>> {
    let input = input.validated()?;
    let id = request_key(&headers)?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let created = sqlx::query("INSERT INTO memories(id,couple_id,author_id,title,body,event_date) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING")
        .bind(id).bind(auth.couple_id).bind(auth.user_id).bind(input.title).bind(input.body).bind(input.event_date).execute(&mut *tx).await?;
    let created = created.rows_affected() != 0;
    if created {
        attach(&mut tx, &auth, id, &input.photos).await?;
        let recipient: Option<Uuid> = sqlx::query_scalar(
            "SELECT user_id FROM couple_members WHERE couple_id=$1 AND user_id<>$2",
        )
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(recipient) = recipient {
            pair_event(&mut tx, &auth, recipient, "memory", id).await?;
        }
    }
    let result = memory_row(&mut tx, &auth, id).await?;
    if !result.owned {
        return Err(ApiError::not_found());
    }
    tx.commit().await?;
    if created {
        state.realtime.change(
            auth.couple_id,
            "memory.created",
            Some(id),
            Some(result.version),
        );
    }
    Ok(Json(result))
}

fn owned_version(entry: &Memory, version: i32) -> ApiResult<()> {
    if !entry.owned {
        return Err(ApiError::forbidden());
    }
    if entry.version != version {
        return Err(ApiError::stale(entry.version));
    }
    Ok(())
}

async fn update_memory(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
    ApiJson(input): ApiJson<MemoryInput>,
) -> ApiResult<Json<Memory>> {
    let input = input.validated()?;
    let version = input
        .version
        .ok_or_else(|| ApiError::invalid("Укажите версию момента"))?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let old = memory_row(&mut tx, &auth, id).await?;
    owned_version(&old, version)?;
    sqlx::query("UPDATE memories SET title=$2,body=$3,event_date=$4,version=version+1 WHERE id=$1")
        .bind(id)
        .bind(input.title)
        .bind(input.body)
        .bind(input.event_date)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM memory_media WHERE memory_id=$1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    attach(&mut tx, &auth, id, &input.photos).await?;
    for photo in old
        .photos
        .into_iter()
        .filter(|photo| !input.photos.contains(photo))
    {
        mark_unused(&mut tx, &auth, photo).await?;
    }
    let result = memory_row(&mut tx, &auth, id).await?;
    tx.commit().await?;
    state.realtime.change(
        auth.couple_id,
        "memory.updated",
        Some(id),
        Some(result.version),
    );
    Ok(Json(result))
}

async fn delete_memory(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
    Query(version): Query<Version>,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let old = memory_row(&mut tx, &auth, id).await?;
    owned_version(&old, version.version)?;
    sqlx::query("DELETE FROM memories WHERE id=$1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    for photo in old.photos {
        mark_unused(&mut tx, &auth, photo).await?;
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "memory.updated", Some(id), None);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn cleanup_loop(db: PgPool, store: MediaStore) {
    let mut tick = tokio::time::interval(Duration::from_secs(300));
    loop {
        tick.tick().await;
        if let Err(error) = erase_queued(&db, &store).await {
            tracing::warn!(%error, "media erasure pending");
        }
        if let Err(error) = cleanup(&db, &store).await {
            tracing::warn!(%error, "media cleanup failed");
        }
    }
}

pub async fn erase_queued(db: &PgPool, store: &MediaStore) -> Result<(), sqlx::Error> {
    let rows: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM media_erasure LIMIT 100")
        .fetch_all(db)
        .await?;
    for id in rows {
        let removal = fs::remove_dir_all(store.directory(id)).await;
        if removal.is_ok()
            || removal.is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        {
            sqlx::query("DELETE FROM media_erasure WHERE id=$1")
                .bind(id)
                .execute(db)
                .await?;
        }
    }
    Ok(())
}

async fn cleanup(db: &PgPool, store: &MediaStore) -> Result<(), sqlx::Error> {
    // Unused uploads can be reclaimed after a day.
    let candidates: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM media m WHERE (purge_at IS NOT NULL OR created_at < now() - interval '24 hours')
         AND NOT EXISTS(SELECT 1 FROM memory_media WHERE media_id=m.id)
         AND NOT EXISTS(SELECT 1 FROM users WHERE avatar_media_id=m.id)
         AND NOT EXISTS(SELECT 1 FROM chat_messages c WHERE c.media_id=m.id) LIMIT 100"
    ).fetch_all(db).await?;
    for id in candidates {
        let mut tx = db.begin().await?;
        let couple: Option<Uuid> = sqlx::query_scalar("SELECT couple_id FROM media WHERE id=$1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(couple) = couple else {
            continue;
        };
        sqlx::query("SELECT id FROM couples WHERE id=$1 FOR UPDATE")
            .bind(couple)
            .execute(&mut *tx)
            .await?;
        let mark = sqlx::query(
            "UPDATE media m SET purge_at=coalesce(purge_at, now()) WHERE id=$1
             AND (purge_at IS NOT NULL OR created_at < now() - interval '24 hours')
             AND NOT EXISTS(SELECT 1 FROM memory_media WHERE media_id=m.id)
             AND NOT EXISTS(SELECT 1 FROM users WHERE avatar_media_id=m.id)
             AND NOT EXISTS(SELECT 1 FROM chat_messages c WHERE c.media_id=m.id)",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        if mark.rows_affected() == 0 {
            continue;
        }
        let removal = fs::remove_dir_all(store.directory(id)).await;
        if removal.is_ok()
            || removal.is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        {
            sqlx::query("DELETE FROM media WHERE id=$1 AND purge_at IS NOT NULL")
                .bind(id)
                .execute(db)
                .await?;
        }
    }

    if let Ok(mut entries) = fs::read_dir(&*store.root).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let Ok(id) = Uuid::parse_str(name.strip_prefix(".pending-").unwrap_or(name)) else {
                continue;
            };
            let old = entry
                .metadata()
                .await
                .ok()
                .and_then(|metadata| metadata.modified().ok())
                .and_then(|date| date.elapsed().ok())
                .is_some_and(|age| age > Duration::from_secs(86_400));
            if old
                && !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM media WHERE id=$1)")
                    .bind(id)
                    .fetch_one(db)
                    .await?
            {
                let _ = fs::remove_dir_all(entry.path()).await;
            }
        }
    }
    Ok(())
}
