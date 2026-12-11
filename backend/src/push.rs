use std::{sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, NaiveTime, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use url::Url;
use uuid::Uuid;
use web_push_native::{
    Auth as PushAuth, WebPushBuilder,
    jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair},
    p256::PublicKey,
};

use crate::{
    api::{ApiError, ApiJson, ApiResult, AppState, Auth, Mutation},
    push_proxy,
};

pub struct Push {
    signing_key: ES256KeyPair,
    subject: String,
    client: reqwest::Client,
}

impl Push {
    pub fn from_env() -> Result<Option<Arc<Self>>, Box<dyn std::error::Error>> {
        let private = std::env::var("VAPID_PRIVATE").unwrap_or_default();
        if private.is_empty() {
            return Ok(None);
        }
        let subject = std::env::var("VAPID_SUBJECT")?;
        let url = Url::parse(&subject)?;
        if !matches!(url.scheme(), "mailto" | "https") || subject.len() > 200 {
            return Err("VAPID_SUBJECT must be a mailto or HTTPS URI".into());
        }
        let signing_key = ES256KeyPair::from_bytes(&URL_SAFE_NO_PAD.decode(private)?)
            .map_err(|_| "Invalid VAPID_PRIVATE key")?;
        let mut client = reqwest::Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .pool_idle_timeout(Duration::from_secs(30))
            .timeout(Duration::from_secs(8));
        if let Some(proxy) = push_proxy::client_proxy()? {
            client = client.proxy(proxy);
        }
        Ok(Some(Arc::new(Self {
            signing_key,
            subject,
            client: client.build()?,
        })))
    }
}

pub async fn check_egress() -> Result<(), Box<dyn std::error::Error>> {
    let push = Push::from_env()?.ok_or("Web Push is not configured")?;
    let response = push
        .client
        .get("https://web.push.apple.com/")
        .send()
        .await?;
    if response.status() != StatusCode::METHOD_NOT_ALLOWED {
        return Err(format!("Unexpected Apple Web Push response: {}", response.status()).into());
    }
    println!("Apple Web Push gateway reached over TLS (HTTP 405 on the connectivity probe).");
    Ok(())
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/push/settings", get(settings).put(update_settings))
        .route("/push/subscriptions", post(subscribe).delete(unsubscribe))
}

#[derive(sqlx::FromRow, Serialize, Deserialize)]
struct Preferences {
    enabled: bool,
    signals: bool,
    touch: bool,
    letters: bool,
    daily: bool,
    meetings: bool,
    timezone: String,
    quiet_start: Option<NaiveTime>,
    quiet_end: Option<NaiveTime>,
    meeting_minutes: i32,
}

#[derive(Serialize)]
struct Settings {
    public_key: Option<String>,
    device_registered: bool,
    preferences: Preferences,
}

async fn settings(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Settings>> {
    let preferences = sqlx::query_as(
        "SELECT coalesce(p.enabled,false) AS enabled,coalesce(p.signals,true) AS signals,
         coalesce(p.touch,true) AS touch,coalesce(p.letters,true) AS letters,coalesce(p.daily,true) AS daily,
         coalesce(p.meetings,true) AS meetings,coalesce(p.timezone,c.timezone) AS timezone,
         p.quiet_start,p.quiet_end,coalesce(p.meeting_minutes,60) AS meeting_minutes
         FROM couples c LEFT JOIN push_preferences p ON p.user_id=$1 WHERE c.id=$2"
    ).bind(auth.user_id).bind(auth.couple_id).fetch_one(&state.db).await?;
    let device_registered = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM push_subscriptions WHERE session_id=$1 AND user_id=$2)",
    )
    .bind(auth.session_id)
    .bind(auth.user_id)
    .fetch_one(&state.db)
    .await?;
    let public_key = state
        .push
        .as_ref()
        .map(|push| URL_SAFE_NO_PAD.encode(vapid_public_key(&push.signing_key)));
    Ok(Json(Settings {
        public_key,
        device_registered,
        preferences,
    }))
}

async fn update_settings(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<Preferences>,
) -> ApiResult<StatusCode> {
    if input.timezone.parse::<Tz>().is_err()
        || !matches!(input.meeting_minutes, 15 | 30 | 60 | 120)
        || !matches!(
            (input.quiet_start, input.quiet_end),
            (None, None) | (Some(_), Some(_))
        )
        || input
            .quiet_start
            .is_some_and(|start| Some(start) == input.quiet_end)
    {
        return Err(ApiError::invalid(
            "Проверьте время, часовой пояс и напоминания",
        ));
    }
    let mut tx = state.db.begin().await?;
    sqlx::query(
        "INSERT INTO push_preferences(user_id,enabled,signals,touch,letters,daily,meetings,timezone,quiet_start,quiet_end,meeting_minutes)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (user_id) DO UPDATE SET enabled=EXCLUDED.enabled,signals=EXCLUDED.signals,touch=EXCLUDED.touch,
         letters=EXCLUDED.letters,daily=EXCLUDED.daily,meetings=EXCLUDED.meetings,timezone=EXCLUDED.timezone,
         quiet_start=EXCLUDED.quiet_start,quiet_end=EXCLUDED.quiet_end,meeting_minutes=EXCLUDED.meeting_minutes"
    ).bind(auth.user_id).bind(input.enabled).bind(input.signals).bind(input.touch).bind(input.letters)
        .bind(input.daily).bind(input.meetings).bind(input.timezone).bind(input.quiet_start).bind(input.quiet_end)
        .bind(input.meeting_minutes).execute(&mut *tx).await?;
    if !input.enabled {
        sqlx::query("DELETE FROM push_outbox q USING push_subscriptions d WHERE d.id=q.device_id AND d.user_id=$1")
            .bind(auth.user_id).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct Subscription {
    endpoint: String,
    keys: Keys,
}
#[derive(Deserialize)]
struct Keys {
    p256dh: String,
    auth: String,
}

pub fn allowed_provider(host: &str) -> bool {
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
        && (matches!(
            host,
            "fcm.googleapis.com" | "updates.push.services.mozilla.com"
        ) || host.ends_with(".push.apple.com"))
}

fn endpoint(input: &str) -> ApiResult<Url> {
    let invalid = || ApiError::invalid("Адрес службы уведомлений не поддерживается");
    let url = Url::parse(input).map_err(|_| invalid())?;
    let host = url.host_str().ok_or_else(invalid)?;
    if input.len() > 2048
        || url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.path() == "/"
        || !allowed_provider(host)
    {
        return Err(invalid());
    }
    Ok(url)
}

async fn subscribe(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<Subscription>,
) -> ApiResult<StatusCode> {
    let invalid = || ApiError::invalid("Некорректные ключи подписки");
    let endpoint = endpoint(&input.endpoint)?;
    let public = URL_SAFE_NO_PAD
        .decode(input.keys.p256dh)
        .map_err(|_| invalid())?;
    let auth_key = URL_SAFE_NO_PAD
        .decode(input.keys.auth)
        .map_err(|_| invalid())?;
    if public.len() != 65
        || PublicKey::from_sec1_bytes(&public).is_err()
        || PushAuth::try_from(auth_key.as_slice()).is_err()
    {
        return Err(invalid());
    }
    if state.push.is_none() {
        return Err(ApiError::conflict("На сервере не настроены уведомления"));
    }
    let mut tx = state.db.begin().await?;
    // Replace the previous binding so a queued event for an old account cannot reach the new account.
    sqlx::query("DELETE FROM push_subscriptions WHERE endpoint=$1 OR session_id=$2")
        .bind(endpoint.as_str())
        .bind(auth.session_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO push_subscriptions(user_id,session_id,endpoint,p256dh,auth_key) VALUES($1,$2,$3,$4,$5)")
        .bind(auth.user_id).bind(auth.session_id).bind(endpoint.as_str()).bind(public).bind(auth_key).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn unsubscribe(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
) -> ApiResult<StatusCode> {
    sqlx::query("DELETE FROM push_subscriptions WHERE session_id=$1 AND user_id=$2")
        .bind(auth.session_id)
        .bind(auth.user_id)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn meeting_reminders(state: &AppState) -> Result<(), sqlx::Error> {
    let updates: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "WITH due AS (
             INSERT INTO meeting_reminders(event_id,user_id,meeting_at,lead_minutes)
             SELECT e.id,m.user_id,e.starts_at,t.lead FROM events e JOIN couple_members m ON m.couple_id=e.couple_id
             LEFT JOIN push_preferences p ON p.user_id=m.user_id
             CROSS JOIN LATERAL (VALUES (1440), (coalesce(p.meeting_minutes,60))) t(lead)
             WHERE e.kind='meeting' AND e.starts_at>now() AND e.starts_at<=now()+interval '24 hours'
               AND e.starts_at-make_interval(mins=>t.lead)
               BETWEEN now()-interval '15 minutes' AND now()
             ON CONFLICT DO NOTHING RETURNING id,event_id,user_id
         )
         INSERT INTO notifications(couple_id,user_id,kind,entity_id,incoming)
         SELECT e.couple_id,d.user_id,'meeting',d.id,true FROM due d JOIN events e ON e.id=d.event_id
         RETURNING couple_id,user_id"
    ).fetch_all(&state.db).await?;
    for (couple, user) in updates {
        state
            .realtime
            .change_user(couple, user, "notification.updated");
    }
    Ok(())
}

#[derive(sqlx::FromRow)]
struct Job {
    notice_id: Uuid,
    device_id: Uuid,
    attempts: i32,
    deadline: DateTime<Utc>,
    endpoint: String,
    p256dh: Vec<u8>,
    auth_key: Vec<u8>,
    kind: String,
    entity_id: Uuid,
    allowed: bool,
    in_quiet: bool,
}

async fn next_job(db: &PgPool) -> Result<Option<Job>, sqlx::Error> {
    sqlx::query_as(
        "WITH next AS (
            SELECT notice_id,device_id FROM push_outbox WHERE available_at<=now()
            ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED
        ), job AS (
            UPDATE push_outbox q SET available_at=now()+interval '30 seconds' FROM next
            WHERE q.notice_id=next.notice_id AND q.device_id=next.device_id RETURNING q.*
        )
        SELECT q.notice_id,q.device_id,q.attempts,q.deadline,d.endpoint,d.p256dh,d.auth_key,n.kind,n.entity_id,
          coalesce(p.enabled AND s.revoked_at IS NULL AND s.expires_at>now() AND n.read_at IS NULL AND (
            CASE n.kind WHEN 'letter' THEN p.letters AND EXISTS (SELECT 1 FROM letters l WHERE l.id=n.entity_id)
            WHEN 'touch_wait' THEN p.touch AND EXISTS (SELECT 1 FROM touch_rounds r WHERE r.id=n.entity_id AND r.status='waiting')
            WHEN 'touch_match' THEN p.touch WHEN 'meeting' THEN p.meetings AND EXISTS (
              SELECT 1 FROM meeting_reminders m JOIN events e ON e.id=m.event_id
              WHERE m.id=n.entity_id AND e.kind='meeting' AND e.starts_at=m.meeting_at AND e.starts_at>now()
                AND m.lead_minutes IN (1440,coalesce(p.meeting_minutes,60)))
            WHEN 'hug' THEN p.signals WHEN 'miss' THEN p.signals ELSE p.daily END
          ),false) AS allowed,
          coalesce(CASE WHEN p.quiet_start<p.quiet_end THEN local.time>=p.quiet_start AND local.time<p.quiet_end
              ELSE local.time>=p.quiet_start OR local.time<p.quiet_end END,false) AS in_quiet
        FROM job q JOIN push_subscriptions d ON d.id=q.device_id JOIN notifications n ON n.id=q.notice_id
        JOIN sessions s ON s.id=d.session_id JOIN push_preferences p ON p.user_id=d.user_id
        CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE p.timezone)::time) local(time)"
    ).fetch_optional(db).await
}

impl Push {
    async fn deliver(&self, job: &Job) -> Option<StatusCode> {
        let endpoint = endpoint(&job.endpoint).ok()?;
        let provider = endpoint.host_str()?.to_owned();
        let key = PublicKey::from_sec1_bytes(&job.p256dh).ok()?;
        let auth = PushAuth::try_from(job.auth_key.as_slice()).ok()?;
        let route = match job.kind.as_str() {
            "letter" => format!("/together?letter={}", job.entity_id),
            "meeting" => "/plans".into(),
            "question" => "/together#question".into(),
            "ritual" => "/together#ritual".into(),
            _ => "/together".into(),
        };
        let payload = serde_json::json!({ "route": route, "id": job.notice_id }).to_string();
        let ttl = (job.deadline - Utc::now()).to_std().unwrap_or_default();
        let request = WebPushBuilder::new(endpoint.as_str().parse().ok()?, key, auth)
            .with_valid_duration(ttl)
            .with_vapid(&self.signing_key, &self.subject)
            .build(payload)
            .ok()?;
        let (parts, bytes) = request.into_parts();
        let topic = job.notice_id.simple().to_string();
        let response = self
            .client
            .post(endpoint)
            .headers(parts.headers)
            .header("Topic", topic)
            .body(bytes)
            .send()
            .await;
        match response {
            Ok(result) => {
                let status = result.status();
                if status.is_success() {
                    tracing::info!(%provider, status = status.as_u16(), "Web Push accepted");
                } else {
                    tracing::warn!(%provider, status = status.as_u16(), "Web Push rejected");
                }
                Some(status)
            }
            Err(error) => {
                tracing::warn!(%provider, timeout = error.is_timeout(), "Web Push transport failed");
                Some(StatusCode::SERVICE_UNAVAILABLE)
            }
        }
    }
}

async fn work(state: &AppState) -> Result<(), sqlx::Error> {
    let Some(push) = &state.push else {
        return Ok(());
    };
    for _ in 0..10 {
        let Some(job) = next_job(&state.db).await? else {
            break;
        };
        let mut retry = None;
        let mut attempts = job.attempts;
        if job.allowed && Utc::now() < job.deadline && attempts < 5 {
            if job.in_quiet {
                retry = Some(60);
            } else if let Some(status) = push.deliver(&job).await {
                attempts += 1;
                if matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE) {
                    sqlx::query("DELETE FROM push_subscriptions WHERE id=$1")
                        .bind(job.device_id)
                        .execute(&state.db)
                        .await?;
                    continue;
                }
                if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
                    retry = Some(15 * 2_i32.pow(attempts as u32));
                }
            }
        }
        if let Some(delay) = retry {
            sqlx::query("UPDATE push_outbox SET available_at=least(deadline,now()+make_interval(secs=>$3)),attempts=$4
                         WHERE notice_id=$1 AND device_id=$2")
                .bind(job.notice_id).bind(job.device_id).bind(f64::from(delay)).bind(attempts).execute(&state.db).await?;
        } else {
            sqlx::query("DELETE FROM push_outbox WHERE notice_id=$1 AND device_id=$2")
                .bind(job.notice_id)
                .bind(job.device_id)
                .execute(&state.db)
                .await?;
        }
    }
    Ok(())
}

pub async fn run(state: AppState) {
    let mut interval = tokio::time::interval(Duration::from_secs(10));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        interval.tick().await;
        if let Err(error) = meeting_reminders(&state).await {
            tracing::warn!(%error, "meeting reminders");
        }
        if let Err(error) = work(&state).await {
            tracing::warn!(%error, "push outbox");
        }
    }
}

pub fn generate_keys() {
    let key = ES256KeyPair::generate();
    println!("VAPID_PRIVATE={}", URL_SAFE_NO_PAD.encode(key.to_bytes()));
}

fn vapid_public_key(key: &ES256KeyPair) -> Vec<u8> {
    key.public_key().public_key().to_bytes_uncompressed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{checked, pair_fixture};
    use serde_json::json;

    #[sqlx::test]
    async fn queues_once_per_recipient_defers_quiet_and_deduplicates_reminders(db: PgPool) {
        let (app, first, second) = pair_fixture(&db).await;
        let recipient: Uuid = sqlx::query_scalar("SELECT id FROM users WHERE login='second'")
            .fetch_one(&db)
            .await
            .unwrap();
        let key = ES256KeyPair::generate();
        let bytes = vapid_public_key(&key);
        assert_eq!(bytes.len(), 65);
        checked(
            &app,
            "PUT",
            "/push/settings",
            Some(json!({
                "enabled":true, "signals":true, "touch":true, "letters":true,
                "daily":true, "meetings":true, "timezone":"UTC", "meeting_minutes":60,
                "quiet_start":"00:00:00", "quiet_end":"23:59:59"
            })),
            &second,
        )
        .await;
        sqlx::query("INSERT INTO push_subscriptions(user_id,session_id,endpoint,p256dh,auth_key)
            SELECT $1,id,'https://fcm.googleapis.com/fcm/send/fixture',$2,$3 FROM sessions WHERE user_id=$1")
            .bind(recipient).bind(&bytes).bind(vec![3_u8;16]).execute(&db).await.unwrap();

        checked(
            &app,
            "POST",
            "/signals",
            Some(json!({"kind":"miss"})),
            &first,
        )
        .await;
        let pending: i64 = sqlx::query_scalar("SELECT count(*) FROM push_outbox")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(pending, 1);
        let job = next_job(&db).await.unwrap().unwrap();
        assert_eq!(job.kind, "miss");
        assert!(job.allowed && job.in_quiet);
        assert!(next_job(&db).await.unwrap().is_none());
        let target = endpoint(&job.endpoint).unwrap();
        assert!(endpoint("https://fcm.googleapis.com.evil.example/token").is_err());
        assert!(endpoint("http://127.0.0.1/token").is_err());
        let request = WebPushBuilder::new(
            target.as_str().parse().unwrap(),
            PublicKey::from_sec1_bytes(&job.p256dh).unwrap(),
            PushAuth::try_from(job.auth_key.as_slice()).unwrap(),
        )
        .with_vapid(&key, "https://only-us.test")
        .build("fixture plaintext")
        .unwrap();
        assert!(request.headers().contains_key("authorization"));
        assert_eq!(request.headers()["content-encoding"], "aes128gcm");
        assert!(
            !request
                .body()
                .windows(17)
                .any(|chunk| chunk == b"fixture plaintext")
        );

        let starts = Utc::now() + chrono::Duration::minutes(59);
        checked(
            &app,
            "POST",
            "/events",
            Some(json!({
                "title":"Скоро встреча", "kind":"meeting", "starts_at":starts, "timezone":"UTC"
            })),
            &first,
        )
        .await;
        let state = AppState::new(
            db.clone(),
            "127.0.0.1:3080".parse().unwrap(),
            "https://only-us.test".into(),
            false,
        )
        .unwrap();
        meeting_reminders(&state).await.unwrap();
        meeting_reminders(&state).await.unwrap();
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM notifications WHERE kind='meeting'")
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(count, 2);
    }
}
