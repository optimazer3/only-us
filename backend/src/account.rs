use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    api::{ApiError, ApiJson, ApiResult, AppState, Auth, Mutation},
    security::{self, SESSION_SECONDS},
};

#[derive(Deserialize)]
pub struct Credentials {
    login: String,
    password: String,
}

#[derive(Deserialize)]
pub struct Registration {
    login: String,
    password: String,
    display_name: String,
    token: String,
    consent: bool,
}

#[derive(Serialize)]
pub struct Me {
    display_name: String,
    avatar_media_id: Option<Uuid>,
    theme: String,
    slot: i16,
    csrf_token: String,
}

#[derive(Deserialize)]
pub struct ProfileChange {
    display_name: Option<String>,
    theme: Option<String>,
}

#[derive(sqlx::FromRow, Serialize)]
pub struct Couple {
    title: Option<String>,
    relationship_date: Option<NaiveDate>,
    timezone: String,
    partner_name: Option<String>,
    partner_avatar: Option<Uuid>,
    days_together: Option<i64>,
    server_now: DateTime<Utc>,
}

#[derive(Deserialize)]
pub struct CoupleChange {
    title: Option<String>,
    relationship_date: Option<NaiveDate>,
    timezone: String,
}

#[derive(Serialize)]
pub struct Invite {
    token: String,
    expires_at: DateTime<Utc>,
}

#[derive(Deserialize)]
pub struct InviteConsent {
    consent: bool,
}

#[derive(sqlx::FromRow, Serialize)]
pub struct Session {
    id: Uuid,
    created_at: DateTime<Utc>,
    last_used_at: DateTime<Utc>,
    current: bool,
}

fn normalize_login(input: &str) -> ApiResult<String> {
    let login = input.trim().to_ascii_lowercase();
    if !(3..=32).contains(&login.len())
        || !login.as_bytes()[0].is_ascii_alphanumeric()
        || !login
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        return Err(ApiError::invalid(
            "Логин: от 3 до 32 латинских букв, цифр или знаков . _ -",
        ));
    }
    Ok(login)
}

fn bounded_text(value: &str, max: usize, message: &'static str) -> ApiResult<String> {
    let text = value.trim();
    if text.is_empty() || text.chars().count() > max || text.chars().any(char::is_control) {
        return Err(ApiError::invalid(message));
    }
    Ok(text.to_owned())
}

fn display_name(name: &str) -> ApiResult<String> {
    bounded_text(name, 60, "Имя должно содержать от 1 до 60 символов")
}

async fn new_password(
    password: String,
    permit: Option<tokio::sync::OwnedSemaphorePermit>,
) -> ApiResult<String> {
    if password.chars().count() < 12 || password.len() > 512 {
        return Err(ApiError::invalid(
            "Пароль должен содержать от 12 символов и занимать до 512 байт",
        ));
    }
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        security::hash_password(&password)
    })
    .await
    .map_err(|_| ApiError::internal())?
    .map_err(|_| ApiError::internal())
}

pub async fn bootstrap(db: &PgPool, login: &str, name: &str, password: String) -> ApiResult<()> {
    let login = normalize_login(login)?;
    let name = display_name(name)?;
    let hash = new_password(password, None).await?;
    let mut tx = db.begin().await?;
    lock_first_account(&mut tx).await?;
    insert_first_account(&mut tx, &login, &name, &hash).await?;
    sqlx::query("DELETE FROM first_registration")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

async fn lock_first_account(db: &mut PgConnection) -> ApiResult<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(7384519261)")
        .execute(&mut *db)
        .await?;
    if sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM users)")
        .fetch_one(&mut *db)
        .await?
    {
        return Err(ApiError::conflict("Первый аккаунт уже создан"));
    }
    Ok(())
}

async fn insert_first_account(
    db: &mut PgConnection,
    login: &str,
    name: &str,
    hash: &str,
) -> ApiResult<Uuid> {
    let user_id = Uuid::new_v4();
    let couple_id = Uuid::new_v4();
    insert_user(db, user_id, login, name, hash).await?;
    sqlx::query("INSERT INTO couples (id) VALUES ($1)")
        .bind(couple_id)
        .execute(&mut *db)
        .await?;
    insert_member(db, couple_id, user_id, 1).await?;
    Ok(user_id)
}

pub async fn issue_setup_token(db: &PgPool) -> ApiResult<String> {
    let mut tx = db.begin().await?;
    lock_first_account(&mut tx).await?;
    let token = security::token().map_err(|_| ApiError::internal())?;
    sqlx::query(
        "INSERT INTO first_registration (token_hash, expires_at) VALUES ($1, now() + interval '30 minutes')
         ON CONFLICT (singleton) DO UPDATE SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at",
    )
    .bind(security::digest(b"only-us-setup", &token))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(token)
}

pub async fn register_first(
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiJson(input): ApiJson<Registration>,
) -> ApiResult<(StatusCode, HeaderMap)> {
    state.check_origin(&headers)?;
    if !state.invite_rate.allow() {
        return Err(ApiError::rate_limited());
    }
    if !security::valid_token(&input.token) {
        return Err(ApiError::invalid_setup());
    }
    let token_hash = security::digest(b"only-us-setup", &input.token);
    if !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM first_registration WHERE token_hash = $1 AND expires_at > now())",
    )
    .bind(&token_hash)
    .fetch_one(&state.db)
    .await?
    {
        return Err(ApiError::invalid_setup());
    }
    if !input.consent {
        return Err(ApiError::invalid("Подтвердите согласие на подключение"));
    }
    let login = normalize_login(&input.login)?;
    let name = display_name(&input.display_name)?;
    let hash = new_password(input.password, Some(state.password_permit()?)).await?;

    let mut tx = state.db.begin().await?;
    lock_first_account(&mut tx).await?;
    let consumed = sqlx::query(
        "DELETE FROM first_registration WHERE token_hash = $1 AND expires_at > clock_timestamp()",
    )
    .bind(token_hash)
    .execute(&mut *tx)
    .await?;
    if consumed.rows_affected() != 1 {
        return Err(ApiError::invalid_setup());
    }
    let user_id = insert_first_account(&mut tx, &login, &name, &hash).await?;
    sqlx::query("UPDATE users SET presence_consent_at = now() WHERE id = $1")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    let cookie = new_session(&mut tx, &state, user_id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, cookie))
}

pub async fn reset_password(db: &PgPool, login: &str, password: String) -> ApiResult<()> {
    let login = normalize_login(login)?;
    let hash = new_password(password, None).await?;
    let mut tx = db.begin().await?;
    let user_id: Uuid =
        sqlx::query_scalar("UPDATE users SET password_hash = $2 WHERE login = $1 RETURNING id")
            .bind(&login)
            .bind(hash)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(ApiError::not_found)?;
    sqlx::query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

async fn insert_user(
    db: &mut PgConnection,
    id: Uuid,
    login: &str,
    name: &str,
    hash: &str,
) -> ApiResult<()> {
    let result = sqlx::query(
        "INSERT INTO users (id, login, display_name, password_hash) VALUES ($1, $2, $3, $4)",
    )
    .bind(id)
    .bind(login)
    .bind(name)
    .bind(hash)
    .execute(db)
    .await;
    match result {
        Err(sqlx::Error::Database(error)) if error.is_unique_violation() => {
            Err(ApiError::conflict("Этот логин уже занят"))
        }
        result => {
            result?;
            Ok(())
        }
    }
}

async fn insert_member(
    db: &mut PgConnection,
    couple_id: Uuid,
    user_id: Uuid,
    slot: i16,
) -> ApiResult<()> {
    sqlx::query("INSERT INTO couple_members (couple_id, user_id, slot) VALUES ($1, $2, $3)")
        .bind(couple_id)
        .bind(user_id)
        .bind(slot)
        .execute(db)
        .await?;
    Ok(())
}

async fn new_session(
    db: &mut PgConnection,
    state: &AppState,
    user_id: Uuid,
) -> ApiResult<HeaderMap> {
    let token = security::token().map_err(|_| ApiError::internal())?;
    sqlx::query("INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + $4 * interval '1 second')")
        .bind(Uuid::new_v4())
        .bind(user_id)
        .bind(security::digest(b"only-us-session", &token))
        .bind(f64::from(SESSION_SECONDS))
        .execute(db).await?;
    state.session_cookie(&token, SESSION_SECONDS)
}

pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiJson(input): ApiJson<Credentials>,
) -> ApiResult<(StatusCode, HeaderMap)> {
    state.check_origin(&headers)?;
    if !state.login_rate.allow() {
        return Err(ApiError::rate_limited());
    }
    if input.password.len() > 512 {
        return Err(ApiError::bad_credentials());
    }
    let login = normalize_login(&input.login).unwrap_or_default();
    let user: Option<(Uuid, String)> =
        sqlx::query_as("SELECT id, password_hash FROM users WHERE login = $1")
            .bind(login)
            .fetch_optional(&state.db)
            .await?;
    let hash = user
        .as_ref()
        .map_or_else(|| state.dummy_hash.to_string(), |(_, hash)| hash.clone());
    let permit = state.password_permit()?;
    let valid = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        security::verify_password(&hash, &input.password)
    })
    .await
    .map_err(|_| ApiError::internal())?;
    let (id, hash) = user
        .filter(|_| valid)
        .ok_or_else(ApiError::bad_credentials)?;
    let mut tx = state.db.begin().await?;
    let current: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM users WHERE id = $1 AND password_hash = $2 FOR UPDATE")
            .bind(id)
            .bind(hash)
            .fetch_optional(&mut *tx)
            .await?;
    if current.is_none() {
        return Err(ApiError::bad_credentials());
    }
    let cookie = new_session(&mut tx, &state, id).await?;
    tx.commit().await?;
    Ok((StatusCode::NO_CONTENT, cookie))
}

pub async fn logout(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
) -> ApiResult<(StatusCode, HeaderMap)> {
    revoke(&state.db, auth.user_id, auth.session_id).await?;
    state
        .realtime
        .change(auth.couple_id, "session.updated", None, None);
    Ok((StatusCode::NO_CONTENT, state.session_cookie("", 0)?))
}

pub async fn me(auth: Auth) -> Json<Me> {
    Json(Me {
        display_name: auth.display_name,
        avatar_media_id: auth.avatar_media_id,
        theme: auth.theme,
        slot: auth.slot,
        csrf_token: auth.csrf_token,
    })
}

pub async fn patch_me(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<ProfileChange>,
) -> ApiResult<StatusCode> {
    let name = input
        .display_name
        .as_deref()
        .map(display_name)
        .transpose()?;
    if input
        .theme
        .as_deref()
        .is_some_and(|theme| !matches!(theme, "system" | "dark" | "light"))
    {
        return Err(ApiError::invalid("Неизвестная тема"));
    }
    sqlx::query("UPDATE users SET display_name = coalesce($2, display_name), theme = coalesce($3, theme) WHERE id = $1")
        .bind(auth.user_id).bind(name).bind(input.theme).execute(&state.db).await?;
    state
        .realtime
        .change(auth.couple_id, "profile.updated", None, None);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn couple(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Couple>> {
    let couple = sqlx::query_as(
        "SELECT c.title, c.relationship_date, c.timezone, partner.display_name AS partner_name, partner.avatar_media_id AS partner_avatar,
            ((now() AT TIME ZONE c.timezone)::date - c.relationship_date)::bigint AS days_together,
            now() AS server_now
         FROM couples c
         LEFT JOIN couple_members cm ON cm.couple_id = c.id AND cm.user_id <> $2
         LEFT JOIN users partner ON partner.id = cm.user_id
         WHERE c.id = $1",
    )
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .fetch_one(&state.db)
    .await?;
    Ok(Json(couple))
}

pub async fn patch_couple(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<CoupleChange>,
) -> ApiResult<StatusCode> {
    let title = input
        .title
        .as_deref()
        .map(|title| bounded_text(title, 80, "Название может содержать до 80 символов"))
        .transpose()?;
    let timezone: chrono_tz::Tz = input
        .timezone
        .parse()
        .map_err(|_| ApiError::invalid("Укажите часовой пояс IANA"))?;
    let today = Utc::now().with_timezone(&timezone).date_naive();
    if input.relationship_date.is_some_and(|date| date > today) {
        return Err(ApiError::invalid("Дата начала ещё не наступила"));
    }
    sqlx::query(
        "UPDATE couples SET title = $2, relationship_date = $3, timezone = $4 WHERE id = $1",
    )
    .bind(auth.couple_id)
    .bind(title)
    .bind(input.relationship_date)
    .bind(timezone.name())
    .execute(&state.db)
    .await?;
    state
        .realtime
        .change(auth.couple_id, "couple.updated", None, None);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn sessions(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Vec<Session>>> {
    let sessions = sqlx::query_as(
        "SELECT id, created_at, last_used_at, id = $2 AS current FROM sessions
         WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
         ORDER BY created_at DESC, id DESC",
    )
    .bind(auth.user_id)
    .bind(auth.session_id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(sessions))
}

pub async fn delete_session(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> ApiResult<(StatusCode, HeaderMap)> {
    if !revoke(&state.db, auth.user_id, id).await? {
        return Err(ApiError::not_found());
    }
    state
        .realtime
        .change(auth.couple_id, "session.updated", None, None);
    let headers = if id == auth.session_id {
        state.session_cookie("", 0)?
    } else {
        HeaderMap::new()
    };
    Ok((StatusCode::NO_CONTENT, headers))
}

async fn revoke(db: &PgPool, user_id: Uuid, id: Uuid) -> ApiResult<bool> {
    let result = sqlx::query("UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL")
        .bind(id).bind(user_id).execute(db).await?;
    Ok(result.rows_affected() != 0)
}

async fn lock_couple(db: &mut PgConnection, couple_id: Uuid) -> ApiResult<()> {
    sqlx::query("SELECT id FROM couples WHERE id = $1 FOR UPDATE")
        .bind(couple_id)
        .fetch_one(db)
        .await?;
    Ok(())
}

async fn revoke_invites(db: &mut PgConnection, couple_id: Uuid) -> ApiResult<()> {
    sqlx::query("UPDATE invites SET revoked_at = now() WHERE couple_id = $1 AND used_at IS NULL AND revoked_at IS NULL")
        .bind(couple_id).execute(db).await?;
    Ok(())
}

pub async fn create_invite(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<InviteConsent>,
) -> ApiResult<(StatusCode, Json<Invite>)> {
    if auth.slot != 1 {
        return Err(ApiError::forbidden());
    }
    if !input.consent {
        return Err(ApiError::invalid("Подтвердите согласие на подключение"));
    }
    let mut tx = state.db.begin().await?;
    lock_couple(&mut tx, auth.couple_id).await?;
    let full: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM couple_members WHERE couple_id = $1 AND slot = 2)",
    )
    .bind(auth.couple_id)
    .fetch_one(&mut *tx)
    .await?;
    if full {
        return Err(ApiError::conflict("Партнёр уже подключён"));
    }
    sqlx::query(
        "UPDATE users SET presence_consent_at = coalesce(presence_consent_at, now()) WHERE id = $1",
    )
    .bind(auth.user_id)
    .execute(&mut *tx)
    .await?;
    revoke_invites(&mut tx, auth.couple_id).await?;
    let token = security::token().map_err(|_| ApiError::internal())?;
    let expires_at = sqlx::query_scalar(
        "INSERT INTO invites (id, couple_id, token_hash, expires_at)
         VALUES ($1, $2, $3, now() + interval '24 hours') RETURNING expires_at",
    )
    .bind(Uuid::new_v4())
    .bind(auth.couple_id)
    .bind(security::digest(b"only-us-invite", &token))
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(Invite { token, expires_at })))
}

pub async fn delete_invite(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
) -> ApiResult<StatusCode> {
    if auth.slot != 1 {
        return Err(ApiError::forbidden());
    }
    let mut tx = state.db.begin().await?;
    lock_couple(&mut tx, auth.couple_id).await?;
    revoke_invites(&mut tx, auth.couple_id).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn accept_invite(
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiJson(input): ApiJson<Registration>,
) -> ApiResult<(StatusCode, HeaderMap)> {
    state.check_origin(&headers)?;
    if !state.invite_rate.allow() {
        return Err(ApiError::rate_limited());
    }
    if !security::valid_token(&input.token) {
        return Err(ApiError::invalid_invite());
    }
    if !input.consent {
        return Err(ApiError::invalid("Подтвердите согласие на подключение"));
    }
    let login = normalize_login(&input.login)?;
    let name = display_name(&input.display_name)?;
    let token_hash = security::digest(b"only-us-invite", &input.token);
    let couple_id: Uuid = sqlx::query_scalar(
        "SELECT couple_id FROM invites
         WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()",
    )
    .bind(&token_hash)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(ApiError::invalid_invite)?;
    let hash = new_password(input.password, Some(state.password_permit()?)).await?;
    let id = Uuid::new_v4();
    let mut tx = state.db.begin().await?;
    lock_couple(&mut tx, couple_id).await?;
    // Validate the expiry again after taking the couple lock.
    let used = sqlx::query(
        "UPDATE invites SET used_at = clock_timestamp()
         WHERE couple_id = $1 AND token_hash = $2 AND used_at IS NULL
           AND revoked_at IS NULL AND expires_at > clock_timestamp()
           AND NOT EXISTS (SELECT 1 FROM couple_members WHERE couple_id = $1 AND slot = 2)",
    )
    .bind(couple_id)
    .bind(token_hash)
    .execute(&mut *tx)
    .await?;
    if used.rows_affected() != 1 {
        return Err(ApiError::invalid_invite());
    }
    insert_user(&mut tx, id, &login, &name, &hash).await?;
    sqlx::query("UPDATE users SET presence_consent_at = now() WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    insert_member(&mut tx, couple_id, id, 2).await?;
    let cookie = new_session(&mut tx, &state, id).await?;
    tx.commit().await?;
    state
        .realtime
        .change(couple_id, "couple.updated", None, None);
    Ok((StatusCode::CREATED, cookie))
}
