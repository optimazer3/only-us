use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    response::Response,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;

use crate::{
    account,
    api::{AppState, router},
};

const ORIGIN: &str = "https://only-us.test";
const TEST_PASSWORD: &str = "OnlyUs test account";

async fn setup(db: &PgPool) -> Router {
    account::bootstrap(db, "first", "Первый", TEST_PASSWORD.into())
        .await
        .unwrap();
    test_router(db)
}

fn test_router(db: &PgPool) -> Router {
    router(
        AppState::new(
            db.clone(),
            "127.0.0.1:3000".parse().unwrap(),
            ORIGIN.into(),
            false,
        )
        .unwrap(),
    )
}

async fn send(
    app: &Router,
    method: &str,
    path: &str,
    body: Option<Value>,
    session: Option<&TestSession>,
) -> Response {
    send_with_key(app, method, path, body, session, uuid::Uuid::new_v4()).await
}

async fn send_with_key(
    app: &Router,
    method: &str,
    path: &str,
    body: Option<Value>,
    session: Option<&TestSession>,
    key: uuid::Uuid,
) -> Response {
    let mut request = Request::builder()
        .method(method)
        .uri(format!("/api/v1{path}"))
        .header("idempotency-key", key.to_string())
        .header("origin", ORIGIN);
    if let Some(session) = session {
        request = request
            .header("cookie", &session.cookie)
            .header("x-csrf-token", &session.csrf);
    }
    let body = body.map_or_else(Body::empty, |value| Body::from(value.to_string()));
    app.clone()
        .oneshot(
            request
                .header("content-type", "application/json")
                .body(body)
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn json_body(response: Response) -> Value {
    let bytes = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[derive(Clone)]
pub(super) struct TestSession {
    cookie: String,
    csrf: String,
}

async fn session_from(app: &Router, response: Response) -> TestSession {
    let header = response.headers()["set-cookie"].to_str().unwrap();
    for attribute in [
        "__Host-only_us=",
        "HttpOnly",
        "SameSite=Strict",
        "Secure",
        "Path=/",
    ] {
        assert!(header.contains(attribute));
    }
    let mut session = TestSession {
        cookie: header.split(';').next().unwrap().into(),
        csrf: String::new(),
    };
    let me = json_body(send(app, "GET", "/me", None, Some(&session)).await).await;
    session.csrf = me["csrf_token"].as_str().unwrap().into();
    session
}

async fn sign_in(app: &Router) -> TestSession {
    let response = send(
        app,
        "POST",
        "/auth/login",
        Some(json!({"login":"first", "password":TEST_PASSWORD})),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    session_from(app, response).await
}

async fn invite(app: &Router, session: &TestSession) -> String {
    let response = send(
        app,
        "POST",
        "/invites",
        Some(json!({"consent":true})),
        Some(session),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    json_body(response).await["token"].as_str().unwrap().into()
}

fn join_body(token: &str, login: &str) -> Value {
    json!({"token":token, "login":login, "display_name":"Второй", "password":TEST_PASSWORD, "consent":true})
}

#[sqlx::test]
async fn first_registration_consumes_only_the_current_token(db: PgPool) {
    let app = test_router(&db);
    let expired = account::issue_setup_token(&db).await.unwrap();
    sqlx::query("UPDATE first_registration SET expires_at = now()")
        .execute(&db)
        .await
        .unwrap();
    let register = |token, login| {
        send(
            &app,
            "POST",
            "/auth/register",
            Some(join_body(token, login)),
            None,
        )
    };
    assert_eq!(
        register(&expired, "first").await.status(),
        StatusCode::NOT_FOUND
    );

    let replaced = account::issue_setup_token(&db).await.unwrap();
    let current = account::issue_setup_token(&db).await.unwrap();
    assert_eq!(
        register(&replaced, "first").await.status(),
        StatusCode::NOT_FOUND
    );
    let foreign_origin = Request::post("/api/v1/auth/register")
        .header("origin", "https://other.test")
        .header("content-type", "application/json")
        .body(Body::from(join_body(&current, "first").to_string()))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(foreign_origin).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );

    let (a, b) = tokio::join!(register(&current, "first"), register(&current, "other"));
    let (created, rejected) = if a.status() == StatusCode::CREATED {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(created.status(), StatusCode::CREATED);
    assert!(matches!(
        rejected.status(),
        StatusCode::CONFLICT | StatusCode::NOT_FOUND
    ));
    let session = session_from(&app, created).await;
    let me = json_body(send(&app, "GET", "/me", None, Some(&session)).await).await;
    assert_eq!(me["slot"], 1);
    assert_eq!(
        register(&current, "third").await.status(),
        StatusCode::NOT_FOUND
    );
    assert!(account::issue_setup_token(&db).await.is_err());
    let members: i64 = sqlx::query_scalar("SELECT count(*) FROM couple_members")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(members, 1);
}

#[sqlx::test]
async fn persists_two_accounts_and_enforces_sessions(db: PgPool) {
    let app = setup(&db).await;
    assert_eq!(
        send(&app, "GET", "/couple", None, None).await.status(),
        StatusCode::UNAUTHORIZED
    );
    let first = sign_in(&app).await;
    let mut bad_csrf = first.clone();
    bad_csrf.csrf = "wrong".into();
    assert_eq!(
        send(
            &app,
            "PATCH",
            "/me",
            Some(json!({"theme":"light"})),
            Some(&bad_csrf)
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );
    let foreign_origin = Request::post("/api/v1/auth/logout")
        .header("origin", "https://other.test")
        .header("cookie", &first.cookie)
        .header("x-csrf-token", &first.csrf)
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(foreign_origin).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let token = invite(&app, &first).await;
    let response = send(
        &app,
        "POST",
        "/invites/accept",
        Some(join_body(&token, "second")),
        None,
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let second = session_from(&app, response).await;
    let couple = json_body(send(&app, "GET", "/couple", None, Some(&second)).await).await;
    assert_eq!(couple["partner_name"], "Первый");
    let first_sessions = json_body(send(&app, "GET", "/sessions", None, Some(&first)).await).await;
    let first_id = first_sessions[0]["id"].as_str().unwrap();
    assert_eq!(
        send(
            &app,
            "DELETE",
            &format!("/sessions/{first_id}"),
            None,
            Some(&second)
        )
        .await
        .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        send(
            &app,
            "POST",
            "/invites",
            Some(json!({"consent":true})),
            Some(&second)
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        send(
            &app,
            "POST",
            "/invites",
            Some(json!({"consent":true})),
            Some(&first)
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        send(
            &app,
            "PATCH",
            "/couple",
            Some(
                json!({"title":"Рядом","timezone":"Europe/Samara","relationship_date":"2020-02-29"})
            ),
            Some(&second)
        )
        .await
        .status(),
        StatusCode::NO_CONTENT
    );
    let restarted = router(
        AppState::new(
            db.clone(),
            "127.0.0.1:3000".parse().unwrap(),
            ORIGIN.into(),
            false,
        )
        .unwrap(),
    );
    let couple = json_body(send(&restarted, "GET", "/couple", None, Some(&first)).await).await;
    assert_eq!(couple["title"], "Рядом");
    assert!(couple["days_together"].as_i64().unwrap() > 0);
    assert_eq!(
        send(&restarted, "POST", "/auth/logout", None, Some(&first))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        send(&app, "GET", "/me", None, Some(&first)).await.status(),
        StatusCode::UNAUTHORIZED
    );
    account::reset_password(&db, "second", "A different test password".into())
        .await
        .unwrap();
    assert_eq!(
        send(&app, "GET", "/me", None, Some(&second)).await.status(),
        StatusCode::UNAUTHORIZED
    );
}

#[sqlx::test]
async fn serializes_invites_and_rejects_revoked_or_expired_links(db: PgPool) {
    let app = setup(&db).await;
    let first = sign_in(&app).await;
    let revoked = invite(&app, &first).await;
    assert_eq!(
        send(&app, "DELETE", "/invites/current", None, Some(&first))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        send(
            &app,
            "POST",
            "/invites/accept",
            Some(join_body(&revoked, "second")),
            None
        )
        .await
        .status(),
        StatusCode::NOT_FOUND
    );
    let expired = invite(&app, &first).await;
    sqlx::query("UPDATE invites SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE revoked_at IS NULL")
        .execute(&db).await.unwrap();
    assert_eq!(
        send(
            &app,
            "POST",
            "/invites/accept",
            Some(join_body(&expired, "second")),
            None
        )
        .await
        .status(),
        StatusCode::NOT_FOUND
    );
    let token = invite(&app, &first).await;
    let (a, b) = tokio::join!(
        send(
            &app,
            "POST",
            "/invites/accept",
            Some(join_body(&token, "second-a")),
            None
        ),
        send(
            &app,
            "POST",
            "/invites/accept",
            Some(join_body(&token, "second-b")),
            None
        ),
    );
    let mut statuses = [a.status(), b.status()];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::CREATED, StatusCode::NOT_FOUND]);
    let members: i64 = sqlx::query_scalar("SELECT count(*) FROM couple_members")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(members, 2);
}

pub(super) async fn pair_fixture(db: &PgPool) -> (Router, TestSession, TestSession) {
    let app = setup(db).await;
    let first = sign_in(&app).await;
    let token = invite(&app, &first).await;
    let accepted = send(
        &app,
        "POST",
        "/invites/accept",
        Some(join_body(&token, "second")),
        None,
    )
    .await;
    assert_eq!(accepted.status(), StatusCode::CREATED);
    let second = session_from(&app, accepted).await;
    (app, first, second)
}

pub(super) async fn checked(
    app: &Router,
    method: &str,
    path: &str,
    body: Option<Value>,
    session: &TestSession,
) -> Value {
    let response = send(app, method, path, body, Some(session)).await;
    let status = response.status();
    if status == StatusCode::NO_CONTENT {
        return Value::Null;
    }
    let body = json_body(response).await;
    assert!(status.is_success(), "{method} {path}: {status} {body}");
    body
}

#[sqlx::test]
async fn chat_retries_pagination_and_attachments_respect_pair_access(db: PgPool) {
    let (app, first, second) = pair_fixture(&db).await;
    sqlx::query(
        "WITH person AS (
            INSERT INTO users (id,login,display_name,password_hash)
            SELECT gen_random_uuid(),'outside','Другой участник',password_hash FROM users WHERE login='first' RETURNING id
         ), pair AS (INSERT INTO couples (id) VALUES (gen_random_uuid()) RETURNING id)
         INSERT INTO couple_members (couple_id,user_id,slot) SELECT pair.id,person.id,1 FROM pair,person",
    ).execute(&db).await.unwrap();
    let login = send(
        &app,
        "POST",
        "/auth/login",
        Some(json!({"login":"outside","password":TEST_PASSWORD})),
        None,
    )
    .await;
    assert_eq!(login.status(), StatusCode::NO_CONTENT);
    let outsider = session_from(&app, login).await;
    let chat = "/chat/messages";
    let original = json!({"body":"Сохрани это сообщение"});
    let key = uuid::Uuid::new_v4();
    let (left, right) = tokio::join!(
        send_with_key(
            &app,
            "POST",
            chat,
            Some(original.clone()),
            Some(&first),
            key
        ),
        send_with_key(
            &app,
            "POST",
            chat,
            Some(original.clone()),
            Some(&first),
            key
        ),
    );
    assert_eq!(left.status(), StatusCode::OK);
    assert_eq!(right.status(), StatusCode::OK);
    assert_eq!(json_body(left).await, json_body(right).await);
    let messages = checked(&app, "GET", chat, None, &second).await;
    assert_eq!(messages.as_array().unwrap().len(), 1);
    assert_eq!(messages[0]["mine"], false);
    assert_eq!(messages[0]["body"], original["body"]);
    assert_eq!(checked(&app, "GET", chat, None, &outsider).await, json!([]));

    let upload = |content: &[u8]| {
        let mut body = b"--chat-test\r\nContent-Disposition: form-data; name=\"video\"; filename=\"clip.mp4\"\r\nContent-Type: video/mp4\r\n\r\n".to_vec();
        body.extend(content);
        body.extend(b"\r\n--chat-test--\r\n");
        Request::post("/api/v1/chat/videos")
            .header("origin", ORIGIN)
            .header("cookie", &first.cookie)
            .header("x-csrf-token", &first.csrf)
            .header("content-type", "multipart/form-data; boundary=chat-test")
            .body(Body::from(body))
            .unwrap()
    };
    let invalid = app
        .clone()
        .oneshot(upload(b"\0\0\0\x10ftypmp42\0\0\0\0"))
        .await
        .unwrap();
    assert_eq!(invalid.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let video = b"\0\0\0\x10ftypmp42\0\0\0\0\0\0\0\x09moov0\0\0\0\x09mdat0";
    let uploaded = app.clone().oneshot(upload(video)).await.unwrap();
    assert_eq!(uploaded.status(), StatusCode::OK);
    let media = json_body(uploaded).await["id"].as_str().unwrap().to_owned();
    let url = format!("/chat/videos/{media}");
    assert_eq!(
        send(&app, "GET", &url, None, Some(&second)).await.status(),
        StatusCode::NOT_FOUND
    );
    let payload = json!({"body":"Видео","media_id":media});
    assert_eq!(
        send(&app, "POST", chat, Some(payload.clone()), Some(&second))
            .await
            .status(),
        StatusCode::NOT_FOUND,
    );
    assert_eq!(
        checked(&app, "POST", chat, Some(payload.clone()), &first).await["media_kind"],
        "mp4"
    );
    assert_eq!(
        send(&app, "POST", chat, Some(payload), Some(&first))
            .await
            .status(),
        StatusCode::NOT_FOUND,
    );
    assert_eq!(
        send(&app, "GET", &url, None, Some(&outsider))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        send(&app, "GET", &url, None, None).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        send(
            &app,
            "DELETE",
            &format!("/media/{media}"),
            None,
            Some(&first)
        )
        .await
        .status(),
        StatusCode::NOT_FOUND,
    );
    let export = checked(&app, "GET", "/me/export", None, &second).await;
    assert_eq!(export["chat"][1]["media_url"], format!("/api/v1{url}"));
    let range = Request::get(format!("/api/v1{url}"))
        .header("cookie", &second.cookie)
        .header("range", "bytes=4-11")
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(range).await.unwrap();
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    assert_eq!(
        to_bytes(response.into_body(), 32).await.unwrap().as_ref(),
        b"ftypmp42"
    );
    let cursor = checked(&app, "GET", chat, None, &first).await[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let page = checked(
        &app,
        "GET",
        &format!("{chat}?before={cursor}"),
        None,
        &first,
    )
    .await;
    assert_eq!(page.as_array().unwrap().len(), 1);
    assert_eq!(page[0]["id"], key.to_string());

    let response = checked(
        &app,
        "POST",
        chat,
        Some(json!({"body":"Ответ", "reply_id":key})),
        &second,
    )
    .await;
    assert_eq!(response["reply"]["body"], original["body"]);
    assert_eq!(
        send(
            &app,
            "PUT",
            &format!("{chat}/{key}/reaction"),
            Some(json!({"reaction":"heart"})),
            Some(&outsider)
        )
        .await
        .status(),
        StatusCode::NOT_FOUND,
    );
    checked(
        &app,
        "PUT",
        &format!("{chat}/{key}/reaction"),
        Some(json!({"reaction":"heart"})),
        &second,
    )
    .await;
    let history = checked(&app, "GET", chat, None, &first).await;
    assert_eq!(history[2]["partner_reaction"], "heart");

    assert_eq!(
        send(
            &app,
            "POST",
            "/me/delete",
            Some(json!({"password":TEST_PASSWORD})),
            Some(&second)
        )
        .await
        .status(),
        StatusCode::NO_CONTENT,
    );
    assert_eq!(checked(&app, "GET", chat, None, &first).await, json!([]));
    assert_eq!(
        send(&app, "GET", &url, None, Some(&first)).await.status(),
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test]
async fn pair_content_persists_and_media_is_private(db: PgPool) {
    let (app, first, second) = pair_fixture(&db).await;
    let event = json!({"title":"Встреча", "kind":"meeting", "starts_at":"2090-10-10T18:00:00Z", "timezone":"UTC"});
    let item = checked(&app, "POST", "/events", Some(event.clone()), &first).await;
    let next = checked(&app, "GET", "/home", None, &second).await;
    assert_eq!(next["meeting"]["meeting"]["id"], item["id"]);
    let path = format!("/events/{}", item["id"].as_str().unwrap());
    let mut edit = event.clone();
    edit["version"] = json!(1);
    edit["title"] = json!("Вечерняя встреча");
    checked(&app, "PATCH", &path, Some(edit.clone()), &second).await;
    assert_eq!(
        send(&app, "PATCH", &path, Some(edit), Some(&first))
            .await
            .status(),
        StatusCode::CONFLICT
    );
    let wish = checked(
        &app,
        "POST",
        "/wishes",
        Some(json!({"title":"Прогулка","category":"Планы"})),
        &first,
    )
    .await;
    let path = format!("/wishes/{}", wish["id"].as_str().unwrap());
    let checked_wish = checked(
        &app,
        "PATCH",
        &path,
        Some(json!({"done":true,"version":1})),
        &second,
    )
    .await;
    assert!(checked_wish["done_at"].is_string());

    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(1600, 800)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let mut multipart = b"--example\r\nContent-Disposition: form-data; name=\"photo\"; filename=\"photo.png\"\r\nContent-Type: image/png\r\n\r\n".to_vec();
    multipart.extend(png.into_inner());
    multipart.extend(b"\r\n--example--\r\n");
    let upload = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/v1/media")
                .header("origin", ORIGIN)
                .header("cookie", &first.cookie)
                .header("x-csrf-token", &first.csrf)
                .header("content-type", "multipart/form-data; boundary=example")
                .body(Body::from(multipart))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = upload.status();
    let uploaded = json_body(upload).await;
    assert!(status.is_success(), "{status} {uploaded}");
    let id = uploaded["id"].as_str().unwrap();
    let media = format!("/media/{id}/preview");
    assert_eq!(
        send(&app, "GET", &media, None, Some(&second))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        send(&app, "GET", &media, None, None).await.status(),
        StatusCode::UNAUTHORIZED
    );

    let input = json!({"title":"Фото","body":"Наша история","event_date":"2025-11-01","photos":[id],"version":1});
    let memory = checked(&app, "POST", "/memories", Some(input.clone()), &first).await;
    let photo = send(&app, "GET", &media, None, Some(&second)).await;
    assert_eq!(photo.status(), StatusCode::OK);
    assert_eq!(photo.headers()["content-type"], "image/jpeg");
    assert_eq!(photo.headers()["cache-control"], "private, no-store");
    let bytes = to_bytes(photo.into_body(), 2 * 1024 * 1024).await.unwrap();
    let cover = image::load_from_memory(&bytes).unwrap();
    assert_eq!((cover.width(), cover.height()), (1280, 640));
    let small = send(
        &app,
        "GET",
        &format!("{media}?small=true"),
        None,
        Some(&second),
    )
    .await;
    assert_eq!(small.status(), StatusCode::OK);
    let bytes = to_bytes(small.into_body(), 1024 * 1024).await.unwrap();
    let thumbnail = image::load_from_memory(&bytes).unwrap();
    assert_eq!((thumbnail.width(), thumbnail.height()), (320, 160));
    let path = format!("/memories/{}", memory["id"].as_str().unwrap());
    assert_eq!(
        send(&app, "PATCH", &path, Some(input), Some(&second))
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    checked(&app, "DELETE", &format!("{path}?version=1"), None, &first).await;
    assert_eq!(
        send(&app, "GET", &media, None, Some(&second))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
}

#[sqlx::test]
async fn signals_limit_each_kind_per_person_and_keep_retries_idempotent(db: PgPool) {
    let (app, first, second) = pair_fixture(&db).await;
    let hug = || Some(json!({"kind":"hug"}));
    let key = uuid::Uuid::new_v4();
    let first_send = send_with_key(&app, "POST", "/signals", hug(), Some(&first), key);
    let retry = send_with_key(&app, "POST", "/signals", hug(), Some(&first), key);
    let (a, b) = tokio::join!(first_send, retry);
    assert_eq!(a.status(), StatusCode::OK);
    assert_eq!(b.status(), StatusCode::OK);
    assert_eq!(
        json_body(a).await["created_at"],
        json_body(b).await["created_at"]
    );

    let limited = send(&app, "POST", "/signals", hug(), Some(&first)).await;
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
    let seconds: u32 = limited.headers()["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((295..=300).contains(&seconds));
    let cooldowns = checked(&app, "GET", "/signals/cooldowns", None, &first).await;
    assert!(cooldowns["hug"].is_string());
    assert!(cooldowns["miss"].is_null());
    let (a, b) = tokio::join!(
        send(
            &app,
            "POST",
            "/signals",
            Some(json!({"kind":"miss"})),
            Some(&first)
        ),
        send(
            &app,
            "POST",
            "/signals",
            Some(json!({"kind":"miss"})),
            Some(&first)
        )
    );
    let mut statuses = [a.status(), b.status()];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::TOO_MANY_REQUESTS]);
    checked(&app, "POST", "/signals", hug(), &second).await;
    sqlx::query("UPDATE signals SET created_at=now()-interval '5 minutes'")
        .execute(&db)
        .await
        .unwrap();
    checked(&app, "POST", "/signals", hug(), &first).await;
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM notifications WHERE incoming AND kind IN ('hug','miss')",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(count, 4);
}

#[sqlx::test]
async fn journal_reactions_belong_to_each_partner_and_stay_inside_the_pair(db: PgPool) {
    let (app, first, second) = pair_fixture(&db).await;
    let memory = checked(
        &app,
        "POST",
        "/memories",
        Some(json!({"title":"Момент","event_date":"2025-11-01"})),
        &first,
    )
    .await;
    assert_eq!(memory["reactions"], json!({"mine":null,"partner":null}));
    let path = format!("/memories/{}", memory["id"].as_str().unwrap());
    let endpoint = format!("{path}/reaction");
    let (a, b) = tokio::join!(
        checked(
            &app,
            "PUT",
            &endpoint,
            Some(json!({"reaction":"heart"})),
            &first
        ),
        checked(
            &app,
            "PUT",
            &endpoint,
            Some(json!({"reaction":"hands"})),
            &second
        )
    );
    assert_eq!(a["mine"], "heart");
    assert_eq!(b["mine"], "hands");
    assert_eq!(
        checked(&app, "GET", &path, None, &second).await["reactions"],
        json!({"mine":"hands","partner":"heart"}),
    );
    for role in ["love", "love"] {
        assert_eq!(
            checked(
                &app,
                "PUT",
                &endpoint,
                Some(json!({"reaction":role})),
                &first
            )
            .await,
            json!({"mine":"love","partner":"hands"}),
        );
    }
    assert_eq!(
        send(
            &app,
            "PUT",
            &endpoint,
            Some(json!({"reaction":"invalid"})),
            Some(&first)
        )
        .await
        .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        send(&app, "PUT", &endpoint, Some(json!({"reaction":null})), None)
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    sqlx::query(
        "WITH person AS (
            INSERT INTO users (id,login,display_name,password_hash)
            SELECT gen_random_uuid(),'outside','Другой участник',password_hash FROM users WHERE login='first' RETURNING id
         ), pair AS (INSERT INTO couples (id) VALUES (gen_random_uuid()) RETURNING id)
         INSERT INTO couple_members (couple_id,user_id,slot) SELECT pair.id,person.id,1 FROM pair,person",
    ).execute(&db).await.unwrap();
    let login = send(
        &app,
        "POST",
        "/auth/login",
        Some(json!({"login":"outside","password":TEST_PASSWORD})),
        None,
    )
    .await;
    assert_eq!(login.status(), StatusCode::NO_CONTENT);
    let outsider = session_from(&app, login).await;
    let comments = format!("{path}/comments");
    let key = uuid::Uuid::new_v4();
    let body = || Some(json!({"body":"Наша история"}));
    assert_eq!(
        send(&app, "GET", &comments, None, Some(&outsider))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        send(&app, "POST", &comments, body(), Some(&outsider))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    for _ in 0..2 {
        let response = send_with_key(&app, "POST", &comments, body(), Some(&second), key).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json_body(response).await["id"], key.to_string());
    }
    let listed = checked(&app, "GET", &comments, None, &first).await;
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["mine"], false);
    assert_eq!(listed[0]["body"], "Наша история");
    let owned_comment = format!("{comments}/{key}");
    assert_eq!(
        send(&app, "DELETE", &owned_comment, None, Some(&first))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    checked(&app, "DELETE", &owned_comment, None, &second).await;
    assert_eq!(
        checked(&app, "GET", &comments, None, &first).await,
        json!([])
    );
    checked(&app, "POST", &comments, body(), &first).await;
    assert_eq!(
        send(
            &app,
            "PUT",
            &endpoint,
            Some(json!({"reaction":"sparkle"})),
            Some(&outsider)
        )
        .await
        .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        checked(
            &app,
            "PUT",
            &endpoint,
            Some(json!({"reaction":null})),
            &first
        )
        .await,
        json!({"mine":null,"partner":"hands"}),
    );
    assert_eq!(
        checked(&app, "GET", "/me/export", None, &first).await["memories"][0]["reactions"],
        json!([{"mine":false,"reaction":"hands"}])
    );
    checked(&app, "DELETE", &format!("{path}?version=1"), None, &first).await;
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM memory_reactions")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
    let remaining: i64 = sqlx::query_scalar("SELECT count(*) FROM memory_comments")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(remaining, 0);
}

#[sqlx::test]
async fn touch_expires_and_private_answers_stay_sealed(db: PgPool) {
    let (app, first, second) = pair_fixture(&db).await;
    let (a, b) = tokio::join!(
        checked(&app, "POST", "/touch/tap", None, &first),
        checked(&app, "POST", "/touch/tap", None, &second)
    );
    assert_eq!(a["round_id"], b["round_id"]);
    let connected = checked(&app, "GET", "/touch", None, &first).await;
    assert_eq!(connected["state"], "connected");
    let stamps: (chrono::DateTime<chrono::Utc>, chrono::DateTime<chrono::Utc>) =
        sqlx::query_as("SELECT matched_at, expires_at FROM touch_rounds")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(stamps.1 - stamps.0, chrono::Duration::hours(6));
    sqlx::query("UPDATE touch_rounds SET initiated_at=now()-interval '7 hours',matched_at=now()-interval '7 hours',expires_at=now()-interval '1 hour'")
        .execute(&db).await.unwrap();
    assert_eq!(
        checked(&app, "GET", "/touch", None, &second).await["state"],
        "idle"
    );
    let waiting = checked(&app, "POST", "/touch/tap", None, &second).await;
    assert_eq!(waiting["initiator_slot"], 2);
    assert_ne!(waiting["round_id"], connected["round_id"]);
    let initiated_at =
        chrono::DateTime::parse_from_rfc3339(waiting["initiated_at"].as_str().unwrap()).unwrap();
    let deadline =
        chrono::DateTime::parse_from_rfc3339(waiting["expires_at"].as_str().unwrap()).unwrap();
    assert_eq!(deadline - initiated_at, chrono::Duration::hours(6));
    assert_eq!(
        send(
            &app,
            "POST",
            "/touch/cancel",
            Some(json!({"round_id":waiting["round_id"]})),
            Some(&second)
        )
        .await
        .status(),
        StatusCode::NOT_FOUND
    );
    sqlx::query(
        "UPDATE touch_rounds SET initiated_at=now()-interval '7 hours' WHERE status='waiting'",
    )
    .execute(&db)
    .await
    .unwrap();
    let reply = format!(
        "/touch/tap?round_id={}",
        waiting["round_id"].as_str().unwrap()
    );
    assert_eq!(
        checked(&app, "POST", &reply, None, &first).await["state"],
        "idle"
    );
    let next = checked(&app, "POST", "/touch/tap", None, &first).await;
    assert_eq!(next["state"], "waiting");
    assert_ne!(next["round_id"], waiting["round_id"]);

    let question = checked(&app, "GET", "/questions/today", None, &first).await;
    let date = question["local_date"].clone();
    checked(
        &app,
        "PUT",
        "/questions/today/answer",
        Some(json!({"local_date":date,"body":"Закрытый ответ"})),
        &first,
    )
    .await;
    let other = checked(&app, "GET", "/questions/today", None, &second).await;
    assert!(other["mine"].is_null() && other["other"].is_null());
    let letter = checked(
        &app,
        "POST",
        "/letters",
        Some(json!({"body":"Закрытое письмо"})),
        &first,
    )
    .await;
    let path = format!("/letters/{}", letter["id"].as_str().unwrap());
    assert!(checked(&app, "GET", &path, None, &second).await["body"].is_null());
    let export = checked(&app, "GET", "/me/export", None, &second).await;
    assert_eq!(export["answers"], json!([]));
    assert!(export["letters"][0]["body"].is_null());
    assert!(!export.to_string().contains("password_hash"));
    checked(
        &app,
        "PUT",
        "/questions/today/answer",
        Some(json!({"local_date":date,"body":"Второй ответ"})),
        &second,
    )
    .await;
    assert_eq!(
        checked(&app, "GET", "/questions/today", None, &second).await["other"],
        "Закрытый ответ"
    );
    assert_eq!(
        checked(&app, "POST", &format!("{path}/open"), None, &second).await["body"],
        "Закрытое письмо"
    );

    checked(
        &app,
        "PUT",
        "/rituals/today/choice",
        Some(json!({"local_date":date,"choice":"film"})),
        &first,
    )
    .await;
    let ritual = checked(&app, "GET", "/rituals/today", None, &second).await;
    assert!(ritual["mine"].is_null() && ritual["result"].is_null());
    checked(
        &app,
        "PUT",
        "/rituals/today/choice",
        Some(json!({"local_date":date,"choice":"custom","custom_text":"  Прогуляться у моря  "})),
        &first,
    )
    .await;
    let sealed = checked(&app, "GET", "/rituals/today", None, &second).await;
    assert!(sealed["other_text"].is_null());
    assert!(
        !checked(&app, "GET", "/me/export", None, &second)
            .await
            .to_string()
            .contains("Прогуляться у моря")
    );
    checked(
        &app,
        "PUT",
        "/rituals/today/choice",
        Some(json!({"local_date":date,"choice":"custom","custom_text":"прогуляться у моря"})),
        &second,
    )
    .await;
    let revealed = checked(&app, "GET", "/rituals/today", None, &first).await;
    assert_eq!(revealed["result"], "match");
    assert_eq!(revealed["mine_text"], "Прогуляться у моря");
    assert_eq!(revealed["other_text"], "прогуляться у моря");
    let inbox = checked(&app, "GET", "/notifications?filter=incoming", None, &second).await;
    assert!(
        inbox["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|n| n["incoming"] == true)
    );

    let ack = checked(
        &app,
        "POST",
        "/couple/deletion",
        Some(json!({"password":TEST_PASSWORD})),
        &first,
    )
    .await;
    assert_eq!(ack["deleted"], false);
    let ack = checked(
        &app,
        "POST",
        "/couple/deletion",
        Some(json!({"password":TEST_PASSWORD})),
        &second,
    )
    .await;
    assert_eq!(ack["deleted"], true);
    assert_eq!(
        send(&app, "GET", "/me", None, Some(&first)).await.status(),
        StatusCode::UNAUTHORIZED
    );
}
