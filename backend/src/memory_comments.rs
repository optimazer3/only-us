use crate::{
    api::{ApiError, ApiJson, ApiResult, AppState, Auth, Mutation},
    common::{pair_lock, request_key, text},
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{delete, get},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;
use uuid::Uuid;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/memories/{id}/comments", get(list).post(create))
        .route("/memories/{id}/comments/{comment}", delete(remove))
}

#[derive(sqlx::FromRow, Serialize)]
struct Comment {
    id: Uuid,
    author_name: String,
    mine: bool,
    body: String,
    created_at: DateTime<Utc>,
}

#[derive(Deserialize)]
struct Page {
    before: Option<Uuid>,
}

#[derive(Deserialize)]
struct Input {
    body: String,
}

async fn require_memory(db: &mut PgConnection, auth: &Auth, memory: Uuid) -> ApiResult<()> {
    let visible: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM memories WHERE id=$1 AND couple_id=$2)")
            .bind(memory)
            .bind(auth.couple_id)
            .fetch_one(db)
            .await?;
    if !visible {
        return Err(ApiError::not_found());
    }
    Ok(())
}

async fn list(
    State(state): State<AppState>,
    auth: Auth,
    Path(memory): Path<Uuid>,
    Query(page): Query<Page>,
) -> ApiResult<Json<Vec<Comment>>> {
    let mut db = state.db.acquire().await?;
    require_memory(&mut db, &auth, memory).await?;
    let comments = sqlx::query_as(
        "SELECT c.id,u.display_name AS author_name,c.author_id=$3 AS mine,c.body,c.created_at
         FROM memory_comments c JOIN users u ON u.id=c.author_id
         WHERE c.memory_id=$1 AND c.couple_id=$2 AND ($4::uuid IS NULL OR (c.created_at,c.id) <
           (SELECT created_at,id FROM memory_comments WHERE id=$4 AND memory_id=$1 AND couple_id=$2))
         ORDER BY c.created_at DESC,c.id DESC LIMIT 20",
    ).bind(memory).bind(auth.couple_id).bind(auth.user_id).bind(page.before).fetch_all(&mut *db).await?;
    Ok(Json(comments))
}

async fn create(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(memory): Path<Uuid>,
    headers: HeaderMap,
    ApiJson(input): ApiJson<Input>,
) -> ApiResult<Json<Comment>> {
    let id = request_key(&headers)?;
    let body = text(&input.body, 1000, true)?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    require_memory(&mut tx, &auth, memory).await?;
    let inserted = sqlx::query(
        "INSERT INTO memory_comments(id,memory_id,couple_id,author_id,body) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(id)
    .bind(memory)
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .bind(body)
    .execute(&mut *tx)
    .await?;
    let comment = sqlx::query_as(
        "SELECT c.id,u.display_name AS author_name,true AS mine,c.body,c.created_at
         FROM memory_comments c JOIN users u ON u.id=c.author_id
         WHERE c.id=$1 AND c.memory_id=$2 AND c.couple_id=$3 AND c.author_id=$4",
    )
    .bind(id)
    .bind(memory)
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(ApiError::not_found)?;
    tx.commit().await?;
    if inserted.rows_affected() != 0 {
        state
            .realtime
            .change(auth.couple_id, "memory.comment", Some(memory), None);
    }
    Ok(Json(comment))
}

async fn remove(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path((memory, id)): Path<(Uuid, Uuid)>,
) -> ApiResult<StatusCode> {
    let removed = sqlx::query(
        "DELETE FROM memory_comments WHERE id=$1 AND memory_id=$2 AND couple_id=$3 AND author_id=$4",
    ).bind(id).bind(memory).bind(auth.couple_id).bind(auth.user_id).execute(&state.db).await?;
    if removed.rows_affected() == 0 {
        return Err(ApiError::not_found());
    }
    state
        .realtime
        .change(auth.couple_id, "memory.comment", Some(memory), None);
    Ok(StatusCode::NO_CONTENT)
}
