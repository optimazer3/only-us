use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::get,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    api::{ApiError, ApiJson, ApiResult, AppState, Auth, Mutation},
    common::{pair_lock, request_key, text},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/events", get(events).post(create_event))
        .route("/events/next", get(next_meeting))
        .route(
            "/events/{id}",
            axum::routing::patch(update_event).delete(delete_event),
        )
        .route("/wishes", get(wishes).post(create_wish))
        .route(
            "/wishes/{id}",
            axum::routing::patch(update_wish).delete(delete_wish),
        )
}

#[derive(sqlx::FromRow, Serialize)]
pub struct Event {
    id: Uuid,
    title: String,
    kind: String,
    starts_at: DateTime<Utc>,
    ends_at: Option<DateTime<Utc>>,
    timezone: String,
    place: String,
    notes: String,
    version: i32,
}

#[derive(Deserialize)]
pub struct EventInput {
    title: String,
    kind: String,
    starts_at: DateTime<Utc>,
    ends_at: Option<DateTime<Utc>>,
    timezone: String,
    #[serde(default)]
    place: String,
    #[serde(default)]
    notes: String,
    version: Option<i32>,
}

impl EventInput {
    fn validated(mut self) -> ApiResult<Self> {
        self.title = text(&self.title, 120, true)?;
        self.place = text(&self.place, 200, false)?;
        self.notes = text(&self.notes, 2000, false)?;
        if !matches!(self.kind.as_str(), "meeting" | "event")
            || self.ends_at.is_some_and(|end| end < self.starts_at)
            || self.timezone.parse::<chrono_tz::Tz>().is_err()
        {
            return Err(ApiError::invalid(
                "Проверьте тип события, дату и часовой пояс",
            ));
        }
        Ok(self)
    }
}

#[derive(Deserialize)]
struct EventRange {
    from: Option<DateTime<Utc>>,
    until: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
pub struct Version {
    pub version: i32,
}

#[derive(Serialize)]
pub struct NextMeeting {
    pub meeting: Option<Event>,
    pub server_now: DateTime<Utc>,
}

async fn events(
    State(state): State<AppState>,
    auth: Auth,
    Query(range): Query<EventRange>,
) -> ApiResult<Json<Vec<Event>>> {
    let rows = sqlx::query_as(
        "SELECT id, title, kind, starts_at, ends_at, timezone, place, notes, version
         FROM events WHERE couple_id = $1 AND ($2::timestamptz IS NULL OR starts_at >= $2)
           AND ($3::timestamptz IS NULL OR starts_at < $3) ORDER BY starts_at, id LIMIT 200",
    )
    .bind(auth.couple_id)
    .bind(range.from)
    .bind(range.until)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
}

pub async fn meeting_snapshot(db: &PgPool, couple_id: Uuid) -> ApiResult<NextMeeting> {
    let server_now = Utc::now();
    let meeting = sqlx::query_as(
        "SELECT id, title, kind, starts_at, ends_at, timezone, place, notes, version
         FROM events WHERE couple_id = $1 AND kind = 'meeting' AND starts_at > $2 ORDER BY starts_at, id LIMIT 1"
    ).bind(couple_id).bind(server_now).fetch_optional(db).await?;
    Ok(NextMeeting {
        meeting,
        server_now,
    })
}

async fn next_meeting(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<NextMeeting>> {
    Ok(Json(meeting_snapshot(&state.db, auth.couple_id).await?))
}

async fn create_event(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    headers: HeaderMap,
    ApiJson(input): ApiJson<EventInput>,
) -> ApiResult<Json<Event>> {
    let id = request_key(&headers)?;
    let input = input.validated()?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    sqlx::query(
        "INSERT INTO events (id, couple_id, created_by, title, kind, starts_at, ends_at, timezone, place, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING"
    ).bind(id).bind(auth.couple_id).bind(auth.user_id).bind(input.title).bind(input.kind)
      .bind(input.starts_at).bind(input.ends_at).bind(input.timezone).bind(input.place).bind(input.notes)
      .execute(&mut *tx).await?;
    let event = event_for_owner(&mut tx, id, &auth).await?;
    tx.commit().await?;
    state.realtime.change(
        auth.couple_id,
        "meeting.updated",
        Some(id),
        Some(event.version),
    );
    Ok(Json(event))
}

async fn event_for_owner(db: &mut PgConnection, id: Uuid, auth: &Auth) -> ApiResult<Event> {
    sqlx::query_as(
        "SELECT id, title, kind, starts_at, ends_at, timezone, place, notes, version
         FROM events WHERE id = $1 AND couple_id = $2 AND created_by = $3",
    )
    .bind(id)
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .fetch_optional(db)
    .await?
    .ok_or_else(ApiError::not_found)
}

async fn update_event(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
    ApiJson(input): ApiJson<EventInput>,
) -> ApiResult<Json<Event>> {
    let input = input.validated()?;
    let version = input
        .version
        .ok_or_else(|| ApiError::invalid("Укажите версию события"))?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let event: Option<Event> = sqlx::query_as(
        "UPDATE events SET title=$4, kind=$5, starts_at=$6, ends_at=$7, timezone=$8, place=$9, notes=$10, version=version+1
         WHERE id=$1 AND couple_id=$2 AND version=$3
         RETURNING id,title,kind,starts_at,ends_at,timezone,place,notes,version"
    ).bind(id).bind(auth.couple_id).bind(version).bind(input.title).bind(input.kind)
      .bind(input.starts_at).bind(input.ends_at).bind(input.timezone).bind(input.place).bind(input.notes)
      .fetch_optional(&mut *tx).await?;
    let Some(event) = event else {
        return Err(event_conflict(&mut tx, id, auth.couple_id).await?);
    };
    tx.commit().await?;
    state.realtime.change(
        auth.couple_id,
        "meeting.updated",
        Some(id),
        Some(event.version),
    );
    Ok(Json(event))
}

async fn event_conflict(db: &mut PgConnection, id: Uuid, couple_id: Uuid) -> ApiResult<ApiError> {
    Ok(
        sqlx::query_scalar("SELECT version FROM events WHERE id=$1 AND couple_id=$2")
            .bind(id)
            .bind(couple_id)
            .fetch_optional(db)
            .await?
            .map_or_else(ApiError::not_found, ApiError::stale),
    )
}

async fn delete_event(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
    Query(version): Query<Version>,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let result = sqlx::query("DELETE FROM events WHERE id=$1 AND couple_id=$2 AND version=$3")
        .bind(id)
        .bind(auth.couple_id)
        .bind(version.version)
        .execute(&mut *tx)
        .await?;
    if result.rows_affected() == 0 {
        return Err(event_conflict(&mut tx, id, auth.couple_id).await?);
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "meeting.updated", Some(id), None);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(sqlx::FromRow, Serialize)]
pub struct Wish {
    id: Uuid,
    title: String,
    category: String,
    done_at: Option<DateTime<Utc>>,
    version: i32,
}

#[derive(Deserialize)]
pub struct WishInput {
    title: String,
    #[serde(default)]
    category: String,
}

#[derive(Deserialize)]
pub struct WishChange {
    title: Option<String>,
    category: Option<String>,
    done: Option<bool>,
    version: i32,
}

async fn wishes(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Vec<Wish>>> {
    let rows = sqlx::query_as("SELECT id,title,category,done_at,version FROM wishes WHERE couple_id=$1 ORDER BY created_at,id")
        .bind(auth.couple_id).fetch_all(&state.db).await?;
    Ok(Json(rows))
}

async fn create_wish(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    headers: HeaderMap,
    ApiJson(input): ApiJson<WishInput>,
) -> ApiResult<Json<Wish>> {
    let id = request_key(&headers)?;
    let title = text(&input.title, 120, true)?;
    let category = text(&input.category, 60, false)?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    sqlx::query("INSERT INTO wishes (id,couple_id,created_by,title,category) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING")
        .bind(id).bind(auth.couple_id).bind(auth.user_id).bind(title).bind(category).execute(&mut *tx).await?;
    let wish: Wish = sqlx::query_as("SELECT id,title,category,done_at,version FROM wishes WHERE id=$1 AND couple_id=$2 AND created_by=$3")
        .bind(id).bind(auth.couple_id).bind(auth.user_id).fetch_optional(&mut *tx).await?.ok_or_else(ApiError::not_found)?;
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "wish.updated", Some(id), Some(wish.version));
    Ok(Json(wish))
}

async fn update_wish(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
    ApiJson(input): ApiJson<WishChange>,
) -> ApiResult<Json<Wish>> {
    let title = input
        .title
        .as_deref()
        .map(|value| text(value, 120, true))
        .transpose()?;
    let category = input
        .category
        .as_deref()
        .map(|value| text(value, 60, false))
        .transpose()?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let wish: Option<Wish> = sqlx::query_as(
        "UPDATE wishes SET title=coalesce($4,title), category=coalesce($5,category),
         done_at=CASE WHEN $6 THEN coalesce(done_at,now()) WHEN NOT $6 THEN NULL ELSE done_at END,
         completed_by=CASE WHEN $6 THEN coalesce(completed_by,$7) WHEN NOT $6 THEN NULL ELSE completed_by END,
         version=version+1 WHERE id=$1 AND couple_id=$2 AND version=$3
         RETURNING id,title,category,done_at,version"
    ).bind(id).bind(auth.couple_id).bind(input.version).bind(title).bind(category)
      .bind(input.done).bind(auth.user_id).fetch_optional(&mut *tx).await?;
    let Some(wish) = wish else {
        return Err(wish_conflict(&mut tx, id, auth.couple_id).await?);
    };
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "wish.updated", Some(id), Some(wish.version));
    Ok(Json(wish))
}

async fn wish_conflict(db: &mut PgConnection, id: Uuid, couple_id: Uuid) -> ApiResult<ApiError> {
    Ok(
        sqlx::query_scalar("SELECT version FROM wishes WHERE id=$1 AND couple_id=$2")
            .bind(id)
            .bind(couple_id)
            .fetch_optional(db)
            .await?
            .map_or_else(ApiError::not_found, ApiError::stale),
    )
}

async fn delete_wish(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
    Query(version): Query<Version>,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let result = sqlx::query("DELETE FROM wishes WHERE id=$1 AND couple_id=$2 AND version=$3")
        .bind(id)
        .bind(auth.couple_id)
        .bind(version.version)
        .execute(&mut *tx)
        .await?;
    if result.rows_affected() == 0 {
        return Err(wish_conflict(&mut tx, id, auth.couple_id).await?);
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "wish.updated", Some(id), None);
    Ok(StatusCode::NO_CONTENT)
}
