use crate::api::{ApiError, ApiJson, ApiResult, AppState, Auth, Mutation};
use axum::{
    Json, Router,
    extract::{Query, State},
    http::StatusCode,
    routing::{get, post},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;
use uuid::Uuid;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/notifications", get(list))
        .route("/notifications/read", post(read))
}

pub async fn pair_event(
    db: &mut PgConnection,
    auth: &Auth,
    recipient: Uuid,
    kind: &str,
    entity: Uuid,
) -> ApiResult<()> {
    sqlx::query(
        "INSERT INTO notifications(couple_id,user_id,actor_id,kind,entity_id,incoming,read_at)
         VALUES($1,$2,$2,$4,$5,false,now()), ($1,$3,$2,$4,$5,true,NULL) ON CONFLICT DO NOTHING",
    )
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .bind(recipient)
    .bind(kind)
    .bind(entity)
    .execute(db)
    .await?;
    Ok(())
}

#[derive(Deserialize)]
struct Filters {
    before: Option<Uuid>,
    filter: Option<String>,
}

#[derive(sqlx::FromRow, Serialize)]
struct Notice {
    id: Uuid,
    kind: String,
    entity_id: Uuid,
    incoming: bool,
    actor_name: Option<String>,
    created_at: DateTime<Utc>,
    read_at: Option<DateTime<Utc>>,
}

#[derive(Serialize)]
struct Inbox {
    items: Vec<Notice>,
    unread: i64,
}

async fn list(
    State(state): State<AppState>,
    auth: Auth,
    Query(filters): Query<Filters>,
) -> ApiResult<Json<Inbox>> {
    let filter = filters.filter.as_deref().unwrap_or("all");
    if !matches!(filter, "all" | "new" | "incoming") {
        return Err(ApiError::invalid("Неизвестный фильтр"));
    }
    let items = sqlx::query_as(
        "SELECT n.id,n.kind,n.entity_id,n.incoming,u.display_name AS actor_name,n.created_at,n.read_at
         FROM notifications n LEFT JOIN users u ON u.id=n.actor_id WHERE n.user_id=$1 AND n.couple_id=$2
         AND ($3='all' OR (n.incoming AND ($3='incoming' OR n.read_at IS NULL)))
         AND ($4::uuid IS NULL OR (n.created_at,n.id) < (SELECT created_at,id FROM notifications WHERE id=$4 AND user_id=$1))
         ORDER BY n.created_at DESC,n.id DESC LIMIT 20"
    ).bind(auth.user_id).bind(auth.couple_id).bind(filter).bind(filters.before).fetch_all(&state.db).await?;
    let unread = sqlx::query_scalar("SELECT count(*) FROM notifications WHERE user_id=$1 AND couple_id=$2 AND incoming AND read_at IS NULL")
        .bind(auth.user_id).bind(auth.couple_id).fetch_one(&state.db).await?;
    Ok(Json(Inbox { items, unread }))
}

#[derive(Deserialize)]
struct Read {
    #[serde(default)]
    all: bool,
    #[serde(default)]
    ids: Vec<Uuid>,
}

async fn read(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<Read>,
) -> ApiResult<StatusCode> {
    if input.ids.len() > 100 {
        return Err(ApiError::invalid("Можно отметить до 100 событий"));
    }
    sqlx::query(
        "UPDATE notifications SET read_at=clock_timestamp()
        WHERE user_id=$1 AND couple_id=$2 AND incoming AND read_at IS NULL AND ($3 OR id=ANY($4))",
    )
    .bind(auth.user_id)
    .bind(auth.couple_id)
    .bind(input.all)
    .bind(input.ids)
    .execute(&state.db)
    .await?;
    state
        .realtime
        .change_user(auth.couple_id, auth.user_id, "notification.updated");
    Ok(StatusCode::NO_CONTENT)
}
