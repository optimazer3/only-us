use crate::api::{ApiError, ApiResult};
use axum::http::HeaderMap;
use chrono::NaiveDate;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

pub fn text(value: &str, max: usize, required: bool) -> ApiResult<String> {
    let value = value.trim();
    if (required && value.is_empty())
        || value.chars().count() > max
        || value.chars().any(|c| c.is_control() && c != '\n')
    {
        return Err(ApiError::invalid("Проверьте длину и содержимое полей"));
    }
    Ok(value.to_owned())
}

pub async fn pair_lock(db: &mut PgConnection, couple: Uuid) -> ApiResult<()> {
    sqlx::query("SELECT id FROM couples WHERE id = $1 FOR UPDATE")
        .bind(couple)
        .fetch_optional(db)
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok(())
}

pub async fn today(db: &mut PgConnection, couple: Uuid) -> ApiResult<NaiveDate> {
    Ok(sqlx::query_scalar(
        "SELECT (clock_timestamp() AT TIME ZONE timezone)::date FROM couples WHERE id = $1",
    )
    .bind(couple)
    .fetch_one(db)
    .await?)
}

pub async fn partner(db: &PgPool, couple: Uuid, user: Uuid) -> ApiResult<Uuid> {
    sqlx::query_scalar("SELECT user_id FROM couple_members WHERE couple_id = $1 AND user_id <> $2")
        .bind(couple)
        .bind(user)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| ApiError::conflict("Сначала подключите партнёра"))
}

pub fn request_key(headers: &HeaderMap) -> ApiResult<Uuid> {
    headers
        .get("idempotency-key")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| Uuid::parse_str(value).ok())
        .ok_or_else(|| ApiError::invalid("Добавьте Idempotency-Key в формате UUID"))
}
