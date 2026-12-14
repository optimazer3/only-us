use std::{fmt, net::SocketAddr, path::Path, sync::Arc};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, FromRequest, FromRequestParts, Request},
    http::{HeaderMap, HeaderValue, StatusCode, header, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Serialize, de::DeserializeOwned};
use sqlx::PgPool;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tower_http::services::{ServeDir, ServeFile};
use url::Url;
use uuid::Uuid;

use crate::{
    account,
    media::{self, MediaStore},
    notifications, plans,
    realtime::{self, Realtime},
    security::{self, RateLimit},
    together,
};

#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub realtime: Realtime,
    pub media: MediaStore,
    pub push: Option<Arc<crate::push::Push>>,
    pub dummy_hash: Arc<str>,
    pub login_rate: Arc<RateLimit>,
    pub invite_rate: Arc<RateLimit>,
    password_workers: Arc<Semaphore>,
    origin: Arc<str>,
    insecure_loopback: bool,
}

impl AppState {
    pub fn from_env(db: PgPool, bind: SocketAddr) -> Result<Self, Box<dyn std::error::Error>> {
        let origin = std::env::var("APP_ORIGIN").map_err(|_| "Укажите APP_ORIGIN в .env")?;
        let allow_insecure = std::env::var("ALLOW_INSECURE_LOOPBACK").as_deref() == Ok("1");
        let mut state = Self::new(db, bind, origin, allow_insecure)?;
        state.push = crate::push::Push::from_env()?;
        Ok(state)
    }

    pub fn new(
        db: PgPool,
        bind: SocketAddr,
        origin: String,
        allow_insecure: bool,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let url = Url::parse(&origin)?;
        let insecure_loopback = url.scheme() == "http"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            && bind.ip().is_loopback()
            && allow_insecure;
        if origin != url.origin().ascii_serialization()
            || (url.scheme() != "https" && !insecure_loopback)
        {
            return Err(
                "APP_ORIGIN должен быть точным HTTPS origin либо разрешённым адресом loopback"
                    .into(),
            );
        }
        let dummy_secret = security::token().map_err(|_| "Не удалось создать случайный токен")?;
        let dummy_hash =
            security::hash_password(&dummy_secret).map_err(|_| "Не удалось настроить Argon2id")?;
        Ok(Self {
            db,
            realtime: Realtime::new(),
            media: MediaStore::from_env(),
            push: None,
            dummy_hash: dummy_hash.into(),
            origin: origin.into(),
            insecure_loopback,
            login_rate: Arc::new(RateLimit::per_minute(12)),
            invite_rate: Arc::new(RateLimit::per_minute(12)),
            password_workers: Arc::new(Semaphore::new(2)),
        })
    }

    fn cookie_name(&self) -> &'static str {
        if self.insecure_loopback {
            "only_us_dev"
        } else {
            "__Host-only_us"
        }
    }

    pub fn check_origin(&self, headers: &HeaderMap) -> ApiResult<()> {
        if headers
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok())
            != Some(&self.origin)
        {
            return Err(ApiError::forbidden());
        }
        Ok(())
    }

    pub fn session_cookie(&self, token: &str, max_age: u32) -> ApiResult<HeaderMap> {
        let secure = if self.insecure_loopback {
            ""
        } else {
            "; Secure"
        };
        let cookie = format!(
            "{}={token}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Strict{secure}",
            self.cookie_name(),
        );
        let mut headers = HeaderMap::new();
        headers.append(
            header::SET_COOKIE,
            HeaderValue::from_str(&cookie).map_err(|_| ApiError::internal())?,
        );
        Ok(headers)
    }

    pub fn password_permit(&self) -> ApiResult<OwnedSemaphorePermit> {
        self.password_workers
            .clone()
            .try_acquire_owned()
            .map_err(|_| ApiError::rate_limited())
    }
}

pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .merge(plans::routes())
        .merge(media::routes())
        .merge(crate::chat::routes())
        .merge(notifications::routes())
        .merge(together::routes())
        .merge(realtime::routes())
        .merge(crate::push::routes())
        .merge(crate::privacy::routes())
        .route("/auth/login", post(account::login))
        .route("/auth/register", post(account::register_first))
        .route("/auth/logout", post(account::logout))
        .route("/me", get(account::me).patch(account::patch_me))
        .route("/home", get(home))
        .route("/couple", get(account::couple).patch(account::patch_couple))
        .route("/invites", post(account::create_invite))
        .route(
            "/invites/current",
            axum::routing::delete(account::delete_invite),
        )
        .route("/invites/accept", post(account::accept_invite))
        .route("/sessions", get(account::sessions))
        .route(
            "/sessions/{id}",
            axum::routing::delete(account::delete_session),
        )
        .fallback(|| async { ApiError::not_found() });
    Router::new()
        .route("/healthz", get(health))
        .nest(
            "/api",
            Router::new()
                .nest("/v1", api)
                .fallback(|| async { ApiError::not_found() }),
        )
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn(response_headers))
        .with_state(state)
}

#[derive(Serialize)]
struct HomeSnapshot {
    server_now: chrono::DateTime<chrono::Utc>,
    presence: Option<realtime::Presence>,
    meeting: plans::NextMeeting,
    touch: together::Touch,
}

async fn home(
    axum::extract::State(state): axum::extract::State<AppState>,
    auth: Auth,
) -> ApiResult<Json<HomeSnapshot>> {
    let (presence, meeting, touch) = tokio::try_join!(
        realtime::presence_snapshot(&state, &auth),
        plans::meeting_snapshot(&state.db, auth.couple_id),
        together::touch_snapshot(&state.db, &auth),
    )?;
    Ok(Json(HomeSnapshot {
        server_now: chrono::Utc::now(),
        presence,
        meeting,
        touch,
    }))
}

pub fn serve_frontend(router: Router, directory: &Path) -> std::io::Result<Router> {
    let index = directory.join("index.html");
    if !index.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "В STATIC_DIR отсутствует index.html",
        ));
    }
    Ok(router
        .nest_service("/assets", ServeDir::new(directory.join("assets")))
        .route_service(
            "/manifest.webmanifest",
            ServeFile::new(directory.join("manifest.webmanifest")),
        )
        .route_service("/sw.js", ServeFile::new(directory.join("sw.js")))
        .fallback_service(ServeFile::new(index)))
}

async fn health(axum::extract::State(state): axum::extract::State<AppState>) -> StatusCode {
    match sqlx::query("SELECT 1").execute(&state.db).await {
        Ok(_) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE,
    }
}

async fn response_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

pub struct ApiJson<T>(pub T);

impl<S: Send + Sync, T: DeserializeOwned> FromRequest<S> for ApiJson<T> {
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &S) -> ApiResult<Self> {
        Json::<T>::from_request(request, state)
            .await
            .map(|Json(value)| Self(value))
            .map_err(|error| match error.status() {
                StatusCode::PAYLOAD_TOO_LARGE => ApiError::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "BODY_TOO_LARGE",
                    "Запрос слишком большой",
                ),
                StatusCode::UNSUPPORTED_MEDIA_TYPE => ApiError::new(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "JSON_REQUIRED",
                    "Ожидается JSON",
                ),
                _ => ApiError::invalid("Проверьте поля запроса"),
            })
    }
}

pub struct Auth {
    pub user_id: Uuid,
    pub session_id: Uuid,
    pub couple_id: Uuid,
    pub slot: i16,
    pub display_name: String,
    pub avatar_media_id: Option<Uuid>,
    pub theme: String,
    pub csrf_token: String,
}

#[derive(sqlx::FromRow)]
struct AuthRow {
    user_id: Uuid,
    session_id: Uuid,
    couple_id: Uuid,
    slot: i16,
    display_name: String,
    avatar_media_id: Option<Uuid>,
    theme: String,
}

impl FromRequestParts<AppState> for Auth {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        let token = parts
            .headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(';'))
            .filter_map(|value| value.trim().split_once('='))
            .find_map(|(name, token)| (name == state.cookie_name()).then_some(token))
            .filter(|value| security::valid_token(value))
            .ok_or_else(ApiError::unauthorized)?;
        let row: AuthRow = sqlx::query_as(
            "SELECT s.id AS session_id, u.id AS user_id, u.display_name, u.avatar_media_id, u.theme, m.couple_id, m.slot
             FROM sessions s JOIN users u ON u.id = s.user_id JOIN couple_members m ON m.user_id = u.id
             WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()",
        ).bind(security::digest(b"only-us-session", token))
            .fetch_optional(&state.db).await?.ok_or_else(ApiError::unauthorized)?;
        sqlx::query(
            "UPDATE sessions SET last_used_at = now()
             WHERE id = $1 AND revoked_at IS NULL AND last_used_at < now() - interval '1 minute'",
        )
        .bind(row.session_id)
        .execute(&state.db)
        .await?;
        Ok(Auth {
            user_id: row.user_id,
            session_id: row.session_id,
            couple_id: row.couple_id,
            slot: row.slot,
            display_name: row.display_name,
            avatar_media_id: row.avatar_media_id,
            theme: row.theme,
            csrf_token: security::csrf_token(token),
        })
    }
}

pub struct Mutation(pub Auth);

impl FromRequestParts<AppState> for Mutation {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        state.check_origin(&parts.headers)?;
        let auth = Auth::from_request_parts(parts, state).await?;
        let csrf = parts
            .headers
            .get("x-csrf-token")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        if !security::csrf_matches(&auth.csrf_token, csrf) {
            return Err(ApiError::forbidden());
        }
        Ok(Self(auth))
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: &'static str,
    request_id: Uuid,
    version: Option<i32>,
    retry_after: Option<u32>,
}

#[derive(Serialize)]
struct ErrorBody {
    code: &'static str,
    message: &'static str,
    request_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<i32>,
}

impl ApiError {
    pub(crate) fn new(status: StatusCode, code: &'static str, message: &'static str) -> Self {
        Self {
            status,
            code,
            message,
            request_id: Uuid::new_v4(),
            version: None,
            retry_after: None,
        }
    }

    pub fn invalid(message: &'static str) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, "INVALID_INPUT", message)
    }

    pub fn conflict(message: &'static str) -> Self {
        Self::new(StatusCode::CONFLICT, "CONFLICT", message)
    }

    pub fn stale(version: i32) -> Self {
        let mut error = Self::new(
            StatusCode::CONFLICT,
            "STALE_VERSION",
            "Запись изменилась. Откройте свежую версию.",
        );
        error.version = Some(version);
        error
    }

    pub fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "AUTH_REQUIRED",
            "Войдите в Only Us",
        )
    }

    pub fn bad_credentials() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "BAD_CREDENTIALS",
            "Неверный логин или пароль",
        )
    }

    pub fn forbidden() -> Self {
        Self::new(StatusCode::FORBIDDEN, "FORBIDDEN", "Действие недоступно")
    }

    pub fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "NOT_FOUND", "Запись не найдена")
    }

    pub fn invalid_setup() -> Self {
        Self::new(
            StatusCode::NOT_FOUND,
            "INVALID_SETUP",
            "Ссылка настройки недействительна или истекла",
        )
    }

    pub fn invalid_invite() -> Self {
        Self::new(
            StatusCode::NOT_FOUND,
            "INVALID_INVITE",
            "Приглашение недействительно или истекло",
        )
    }

    pub fn rate_limited() -> Self {
        Self::new(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMITED",
            "Слишком много попыток. Попробуйте через минуту",
        )
    }

    pub fn signal_cooldown(seconds: u32) -> Self {
        let mut error = Self::new(
            StatusCode::TOO_MANY_REQUESTS,
            "SIGNAL_COOLDOWN",
            "Этот знак можно отправлять раз в пять минут",
        );
        error.retry_after = Some(seconds);
        error
    }

    pub fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL",
            "Сервис временно недоступен",
        )
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message)
    }
}

impl std::error::Error for ApiError {}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = ErrorBody {
            code: self.code,
            message: self.message,
            request_id: self.request_id,
            version: self.version,
        };
        let mut response = (self.status, Json(body)).into_response();
        if self.status == StatusCode::TOO_MANY_REQUESTS {
            response.headers_mut().insert(
                header::RETRY_AFTER,
                HeaderValue::from(self.retry_after.unwrap_or(60)),
            );
        }
        response
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(error: sqlx::Error) -> Self {
        let rejection = Self::internal();
        let code = error.as_database_error().and_then(|error| error.code());
        tracing::error!(request_id = %rejection.request_id, db_code = ?code, "database operation failed");
        rejection
    }
}
