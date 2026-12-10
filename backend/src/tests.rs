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
    let mut request = Request::builder()
        .method(method)
        .uri(format!("/api/v1{path}"))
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
struct TestSession {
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
