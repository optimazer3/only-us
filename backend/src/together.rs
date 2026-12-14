use crate::{
    api::{ApiError, ApiJson, ApiResult, AppState, Auth, Mutation},
    common::{pair_lock, partner, request_key, text, today},
    notifications::pair_event,
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post, put},
};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/signals", get(signals).post(signal))
        .route("/signals/cooldowns", get(signal_cooldowns))
        .route("/touch", get(touch))
        .route("/touch/tap", post(tap))
        .route(
            "/moods/current",
            get(moods).put(save_mood).delete(clear_mood),
        )
        .route("/questions/today", get(question))
        .route("/questions/today/answer", put(answer).delete(erase_answer))
        .route("/rituals/today", get(ritual))
        .route(
            "/rituals/today/choice",
            put(choose_ritual).delete(erase_choice),
        )
        .route("/letters", get(letters).post(create_letter))
        .route(
            "/letters/{id}",
            get(letter).patch(edit_draft).delete(delete_letter),
        )
        .route("/letters/{id}/open", post(open_letter))
        .route("/letters/{id}/send", post(send_draft))
}

#[derive(Deserialize)]
struct SignalInput {
    kind: String,
}

#[derive(sqlx::FromRow, Serialize)]
struct Signal {
    kind: String,
    created_at: DateTime<Utc>,
    next_at: DateTime<Utc>,
    server_now: DateTime<Utc>,
}

async fn signals(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Vec<Signal>>> {
    let rows = sqlx::query_as(
        "SELECT kind,created_at,created_at+interval '5 minutes' AS next_at,statement_timestamp() AS server_now
         FROM signals WHERE couple_id=$1 ORDER BY created_at DESC LIMIT 20",
    )
    .bind(auth.couple_id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
}

#[derive(sqlx::FromRow, Serialize)]
struct SignalCooldowns {
    hug: Option<DateTime<Utc>>,
    miss: Option<DateTime<Utc>>,
    server_now: DateTime<Utc>,
}

async fn signal_cooldowns(
    State(state): State<AppState>,
    auth: Auth,
) -> ApiResult<Json<SignalCooldowns>> {
    let rows = sqlx::query_as(
        "SELECT statement_timestamp() AS server_now,
          (SELECT created_at+interval '5 minutes' FROM signals
             WHERE couple_id=$1 AND sender_id=$2 AND kind='hug' ORDER BY created_at DESC LIMIT 1) AS hug,
          (SELECT created_at+interval '5 minutes' FROM signals
             WHERE couple_id=$1 AND sender_id=$2 AND kind='miss' ORDER BY created_at DESC LIMIT 1) AS miss",
    ).bind(auth.couple_id).bind(auth.user_id).fetch_one(&state.db).await?;
    Ok(Json(rows))
}

async fn signal(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    headers: HeaderMap,
    ApiJson(input): ApiJson<SignalInput>,
) -> ApiResult<Json<Signal>> {
    let request = request_key(&headers)?;
    if !matches!(input.kind.as_str(), "hug" | "miss") {
        return Err(ApiError::invalid("Выберите знак любви"));
    }
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let previous: Option<Signal> = sqlx::query_as(
        "SELECT kind,created_at,created_at+interval '5 minutes' AS next_at,statement_timestamp() AS server_now
         FROM signals WHERE sender_id=$1 AND client_request_id=$2 AND couple_id=$3",
    ).bind(auth.user_id).bind(request).bind(auth.couple_id).fetch_optional(&mut *tx).await?;
    if let Some(previous) = previous {
        if previous.kind != input.kind {
            return Err(ApiError::conflict(
                "Этот запрос уже использован для другого знака",
            ));
        }
        return Ok(Json(previous));
    }
    let wait: i32 = sqlx::query_scalar(
        "SELECT coalesce((SELECT greatest(0,ceil(extract(epoch FROM
            (created_at+interval '5 minutes'-statement_timestamp()))))::integer FROM signals
         WHERE couple_id=$1 AND sender_id=$2 AND kind=$3 ORDER BY created_at DESC LIMIT 1),0)",
    )
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .bind(&input.kind)
    .fetch_one(&mut *tx)
    .await?;
    if wait > 0 {
        return Err(ApiError::signal_cooldown(wait as u32));
    }
    let recipient: Uuid =
        sqlx::query_scalar("SELECT user_id FROM couple_members WHERE couple_id=$1 AND user_id<>$2")
            .bind(auth.couple_id)
            .bind(auth.user_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| ApiError::conflict("Сначала подключите партнёра"))?;
    let result: Signal = sqlx::query_as(
        "INSERT INTO signals(sender_id,client_request_id,couple_id,receiver_id,kind,created_at)
         VALUES($1,$2,$3,$4,$5,statement_timestamp())
         RETURNING kind,created_at,created_at+interval '5 minutes' AS next_at,statement_timestamp() AS server_now",
    ).bind(auth.user_id).bind(request).bind(auth.couple_id).bind(recipient).bind(input.kind).fetch_one(&mut *tx).await?;
    pair_event(&mut tx, &auth, recipient, &result.kind, request).await?;
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "signal.created", Some(request), None);
    Ok(Json(result))
}

#[derive(sqlx::FromRow)]
struct Round {
    id: Uuid,
    status: String,
    initiator_id: Uuid,
    initiator_slot: i16,
    responder_slot: Option<i16>,
    initiated_at: DateTime<Utc>,
    matched_at: Option<DateTime<Utc>>,
    expires_at: Option<DateTime<Utc>>,
    version: i32,
}

#[derive(Serialize)]
pub struct Touch {
    state: String,
    round_id: Option<Uuid>,
    initiator_slot: Option<i16>,
    responder_slot: Option<i16>,
    viewer_slot: i16,
    initiated_at: Option<DateTime<Utc>>,
    matched_at: Option<DateTime<Utc>>,
    expires_at: Option<DateTime<Utc>>,
    server_now: DateTime<Utc>,
    version: Option<i32>,
}

async fn active_round(db: &mut PgConnection, couple: Uuid) -> ApiResult<Option<Round>> {
    Ok(sqlx::query_as(
        "SELECT r.id,r.status,r.initiator_id,i.slot AS initiator_slot,p.slot AS responder_slot,
         r.initiated_at,r.matched_at,
         CASE WHEN r.status='waiting' THEN r.initiated_at+interval '6 hours' ELSE r.expires_at END AS expires_at,r.version
         FROM touch_rounds r JOIN couple_members i ON i.couple_id=r.couple_id AND i.user_id=r.initiator_id
         LEFT JOIN couple_members p ON p.couple_id=r.couple_id AND p.user_id=r.responder_id
         WHERE r.couple_id=$1 AND r.status IN ('waiting','connected')"
    ).bind(couple).fetch_optional(db).await?)
}

pub async fn touch_snapshot(db: &PgPool, auth: &Auth) -> ApiResult<Touch> {
    let mut connection = db.acquire().await?;
    let round = active_round(&mut connection, auth.couple_id).await?;
    let server_now = Utc::now();
    let round = round.filter(|entry| entry.expires_at.is_none_or(|expires| expires > server_now));
    Ok(Touch {
        state: round
            .as_ref()
            .map_or_else(|| "idle".into(), |entry| entry.status.clone()),
        round_id: round.as_ref().map(|entry| entry.id),
        initiator_slot: round.as_ref().map(|entry| entry.initiator_slot),
        responder_slot: round.as_ref().and_then(|entry| entry.responder_slot),
        viewer_slot: auth.slot,
        initiated_at: round.as_ref().map(|entry| entry.initiated_at),
        matched_at: round.as_ref().and_then(|entry| entry.matched_at),
        expires_at: round.as_ref().and_then(|entry| entry.expires_at),
        server_now,
        version: round.as_ref().map(|entry| entry.version),
    })
}

async fn touch(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Touch>> {
    Ok(Json(touch_snapshot(&state.db, &auth).await?))
}

#[derive(Deserialize)]
struct TapTarget {
    round_id: Option<Uuid>,
}

async fn tap(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Query(target): Query<TapTarget>,
    headers: HeaderMap,
) -> ApiResult<Json<Touch>> {
    let key = request_key(&headers)?;
    let recipient = partner(&state.db, auth.couple_id, auth.user_id).await?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let fresh = sqlx::query(
        "INSERT INTO touch_requests(actor_id,key) VALUES($1,$2) ON CONFLICT DO NOTHING",
    )
    .bind(auth.user_id)
    .bind(key)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        != 0;
    let mut changed = None;
    if fresh {
        let now: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
            .fetch_one(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE touch_rounds SET status='expired',version=version+1
            WHERE couple_id=$1 AND ((status='connected' AND expires_at<=$2)
            OR (status='waiting' AND initiated_at+interval '6 hours'<=$2))",
        )
        .bind(auth.couple_id)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        match active_round(&mut tx, auth.couple_id).await? {
            None if target.round_id.is_none() => {
                let id = Uuid::new_v4();
                sqlx::query("INSERT INTO touch_rounds(id,couple_id,initiator_id,status) VALUES($1,$2,$3,'waiting')")
                    .bind(id).bind(auth.couple_id).bind(auth.user_id).execute(&mut *tx).await?;
                pair_event(&mut tx, &auth, recipient, "touch_wait", id).await?;
                changed = Some((id, 1));
            }
            Some(round)
                if round.status == "waiting"
                    && round.initiator_id != auth.user_id
                    && target.round_id.is_none_or(|id| id == round.id) =>
            {
                sqlx::query(
                    "UPDATE touch_rounds SET responder_id=$2,status='connected',matched_at=$3,
                     expires_at=$3 + interval '6 hours',version=version+1 WHERE id=$1",
                )
                .bind(round.id)
                .bind(auth.user_id)
                .bind(now)
                .execute(&mut *tx)
                .await?;
                pair_event(&mut tx, &auth, recipient, "touch_match", round.id).await?;
                changed = Some((round.id, round.version + 1));
            }
            _ => {}
        }
    }
    tx.commit().await?;
    if let Some((id, version)) = changed {
        state
            .realtime
            .change(auth.couple_id, "touch.updated", Some(id), Some(version));
    }
    Ok(Json(touch_snapshot(&state.db, &auth).await?))
}

#[derive(sqlx::FromRow, Serialize)]
struct Mood {
    mine: bool,
    mood: String,
    note: String,
    shared_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
}

#[derive(Deserialize)]
struct MoodInput {
    mood: String,
    #[serde(default)]
    note: String,
}

async fn moods(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Vec<Mood>>> {
    let rows = sqlx::query_as("SELECT author_id=$2 AS mine,mood,note,shared_at,expires_at FROM moods WHERE couple_id=$1 AND expires_at>now()")
        .bind(auth.couple_id).bind(auth.user_id).fetch_all(&state.db).await?;
    Ok(Json(rows))
}

async fn save_mood(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<MoodInput>,
) -> ApiResult<StatusCode> {
    if !matches!(
        input.mood.as_str(),
        "happy" | "calm" | "miss" | "tired" | "sad" | "support"
    ) {
        return Err(ApiError::invalid("Выберите настроение"));
    }
    let note = text(&input.note, 400, false)?;
    sqlx::query("INSERT INTO moods(couple_id,author_id,mood,note,shared_at,expires_at) VALUES($1,$2,$3,$4,now(),now()+interval '24 hours')
        ON CONFLICT (author_id) DO UPDATE SET mood=EXCLUDED.mood,note=EXCLUDED.note,shared_at=EXCLUDED.shared_at,expires_at=EXCLUDED.expires_at")
        .bind(auth.couple_id).bind(auth.user_id).bind(input.mood).bind(note).execute(&state.db).await?;
    state
        .realtime
        .change(auth.couple_id, "mood.updated", None, None);
    Ok(StatusCode::NO_CONTENT)
}

async fn clear_mood(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
) -> ApiResult<StatusCode> {
    sqlx::query("DELETE FROM moods WHERE couple_id=$1 AND author_id=$2")
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .execute(&state.db)
        .await?;
    state
        .realtime
        .change(auth.couple_id, "mood.updated", None, None);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(sqlx::FromRow, Serialize)]
struct Question {
    local_date: NaiveDate,
    prompt: String,
    mine: Option<String>,
    other: Option<String>,
    locked: bool,
}

async fn ensure_question(db: &mut PgConnection, couple: Uuid, date: NaiveDate) -> ApiResult<()> {
    sqlx::query(
        "INSERT INTO daily_questions(couple_id,local_date,question_id)
         SELECT $1,$2,id FROM questions ORDER BY id
         OFFSET (SELECT count(*) FROM daily_questions WHERE couple_id=$1) % (SELECT count(*) FROM questions)
         LIMIT 1 ON CONFLICT DO NOTHING"
    ).bind(couple).bind(date).execute(db).await?;
    Ok(())
}

async fn question(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Question>> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let date = today(&mut tx, auth.couple_id).await?;
    ensure_question(&mut tx, auth.couple_id, date).await?;
    let result = sqlx::query_as(
        "SELECT q.local_date,p.prompt,m.body AS mine,
         CASE WHEN m.user_id IS NOT NULL AND q.revealed_at IS NOT NULL THEN o.body END AS other,
         q.revealed_at IS NOT NULL AS locked
         FROM daily_questions q JOIN questions p ON p.id=q.question_id
         LEFT JOIN question_answers m ON m.couple_id=q.couple_id AND m.local_date=q.local_date AND m.user_id=$3
         LEFT JOIN question_answers o ON o.couple_id=q.couple_id AND o.local_date=q.local_date AND o.user_id<>$3
         WHERE q.couple_id=$1 AND q.local_date=$2"
    ).bind(auth.couple_id).bind(date).bind(auth.user_id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
struct Answer {
    body: String,
    local_date: NaiveDate,
}

async fn answer(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<Answer>,
) -> ApiResult<StatusCode> {
    let body = text(&input.body, 2000, true)?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    let date = today(&mut tx, auth.couple_id).await?;
    if date != input.local_date {
        return Err(ApiError::conflict("Откройте вопрос на новый день"));
    }
    ensure_question(&mut tx, auth.couple_id, date).await?;
    let locked: bool = sqlx::query_scalar(
        "SELECT revealed_at IS NOT NULL FROM daily_questions WHERE couple_id=$1 AND local_date=$2",
    )
    .bind(auth.couple_id)
    .bind(date)
    .fetch_one(&mut *tx)
    .await?;
    if locked {
        return Err(ApiError::conflict("Ответы уже открыты"));
    }
    sqlx::query(
        "INSERT INTO question_answers(couple_id,local_date,user_id,body) VALUES($1,$2,$3,$4)
        ON CONFLICT (couple_id,local_date,user_id) DO UPDATE SET body=EXCLUDED.body",
    )
    .bind(auth.couple_id)
    .bind(date)
    .bind(auth.user_id)
    .bind(body)
    .execute(&mut *tx)
    .await?;
    let other: Option<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM question_answers WHERE couple_id=$1 AND local_date=$2 AND user_id<>$3",
    )
    .bind(auth.couple_id)
    .bind(date)
    .bind(auth.user_id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(other) = other {
        sqlx::query(
            "UPDATE daily_questions SET revealed_at=now() WHERE couple_id=$1 AND local_date=$2",
        )
        .bind(auth.couple_id)
        .bind(date)
        .execute(&mut *tx)
        .await?;
        pair_event(&mut tx, &auth, other, "question", Uuid::new_v4()).await?;
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "question.updated", None, None);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct DailyDate {
    local_date: NaiveDate,
}

async fn erase_answer(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<DailyDate>,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    sqlx::query("DELETE FROM question_answers WHERE couple_id=$1 AND user_id=$2 AND local_date=$3")
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .bind(input.local_date)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "question.updated", None, None);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
struct Ritual {
    local_date: NaiveDate,
    mine: Option<String>,
    mine_text: Option<String>,
    other_text: Option<String>,
    result: Option<&'static str>,
}

async fn ritual(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Ritual>> {
    let mut db = state.db.acquire().await?;
    let date = today(&mut db, auth.couple_id).await?;
    let choices: Vec<(bool, String, Option<String>)> = sqlx::query_as(
        "SELECT user_id=$3,choice,custom_text FROM ritual_choices WHERE couple_id=$1 AND local_date=$2",
    )
    .bind(auth.couple_id)
    .bind(date)
    .bind(auth.user_id)
    .fetch_all(&mut *db)
    .await?;
    let result = match choices.as_slice() {
        [a, b]
            if a.1 == b.1
                && a.2.as_deref().map(str::to_lowercase)
                    == b.2.as_deref().map(str::to_lowercase) =>
        {
            Some("match")
        }
        [_, _] => Some("different"),
        _ => None,
    };
    let mut mine = None;
    let mut mine_text = None;
    let mut other_text = None;
    for (own, choice, custom_text) in choices {
        if own {
            mine = Some(choice);
            mine_text = custom_text;
        } else if result.is_some() {
            other_text = custom_text;
        }
    }
    Ok(Json(Ritual {
        local_date: date,
        mine,
        mine_text,
        other_text,
        result,
    }))
}

#[derive(Deserialize)]
struct Choice {
    choice: String,
    custom_text: Option<String>,
    local_date: NaiveDate,
}

async fn choose_ritual(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<Choice>,
) -> ApiResult<StatusCode> {
    let custom_text = match input.choice.as_str() {
        "custom" => Some(text(
            input.custom_text.as_deref().unwrap_or_default(),
            150,
            true,
        )?),
        "film" | "call" | "photo" | "talk" if input.custom_text.is_none() => None,
        _ => return Err(ApiError::invalid("Выберите ритуал")),
    };
    save_ritual(
        state,
        auth,
        input.local_date,
        Some((input.choice, custom_text)),
    )
    .await
}

async fn erase_choice(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<DailyDate>,
) -> ApiResult<StatusCode> {
    save_ritual(state, auth, input.local_date, None).await
}

async fn save_ritual(
    state: AppState,
    auth: Auth,
    date: NaiveDate,
    choice: Option<(String, Option<String>)>,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    if today(&mut tx, auth.couple_id).await? != date {
        return Err(ApiError::conflict("Откройте ритуал на новый день"));
    }
    let choices: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM ritual_choices WHERE couple_id=$1 AND local_date=$2",
    )
    .bind(auth.couple_id)
    .bind(date)
    .fetch_all(&mut *tx)
    .await?;
    if choices.len() == 2 {
        return Err(ApiError::conflict("Ваши варианты уже выбраны"));
    }
    if let Some((choice, custom_text)) = choice {
        sqlx::query(
            "INSERT INTO ritual_choices(couple_id,local_date,user_id,choice,custom_text) VALUES($1,$2,$3,$4,$5)
            ON CONFLICT (couple_id,local_date,user_id) DO UPDATE SET choice=EXCLUDED.choice,custom_text=EXCLUDED.custom_text",
        )
        .bind(auth.couple_id)
        .bind(date)
        .bind(auth.user_id)
        .bind(choice)
        .bind(custom_text)
        .execute(&mut *tx)
        .await?;
        if let Some(other) = choices.first().copied().filter(|id| *id != auth.user_id) {
            pair_event(&mut tx, &auth, other, "ritual", Uuid::new_v4()).await?;
        }
    } else {
        sqlx::query(
            "DELETE FROM ritual_choices WHERE couple_id=$1 AND local_date=$2 AND user_id=$3",
        )
        .bind(auth.couple_id)
        .bind(date)
        .bind(auth.user_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "ritual.updated", None, None);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(sqlx::FromRow, Serialize)]
struct Letter {
    id: Uuid,
    mine: bool,
    body: Option<String>,
    created_at: DateTime<Utc>,
    sent_at: Option<DateTime<Utc>>,
    opened_at: Option<DateTime<Utc>>,
}

const LETTER_FIELDS: &str =
    "id,sender_id=$2 AS mine,CASE WHEN sender_id=$2 OR opened_at IS NOT NULL THEN body END AS body,
    created_at,sent_at,CASE WHEN receiver_id=$2 THEN opened_at END AS opened_at";
const LETTER_SCOPE: &str =
    "couple_id=$1 AND (sender_id=$2 OR (receiver_id=$2 AND sent_at IS NOT NULL))";

async fn letters(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Vec<Letter>>> {
    let query = format!(
        "SELECT {LETTER_FIELDS} FROM letters WHERE {LETTER_SCOPE} ORDER BY created_at DESC,id DESC LIMIT 100"
    );
    Ok(Json(
        sqlx::query_as(&query)
            .bind(auth.couple_id)
            .bind(auth.user_id)
            .fetch_all(&state.db)
            .await?,
    ))
}

async fn letter_row(db: &mut PgConnection, auth: &Auth, id: Uuid) -> ApiResult<Letter> {
    let query = format!("SELECT {LETTER_FIELDS} FROM letters WHERE {LETTER_SCOPE} AND id=$3");
    sqlx::query_as(&query)
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or_else(ApiError::not_found)
}

async fn letter(
    State(state): State<AppState>,
    auth: Auth,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Letter>> {
    let mut db = state.db.acquire().await?;
    Ok(Json(letter_row(&mut db, &auth, id).await?))
}

#[derive(Deserialize)]
struct LetterInput {
    body: String,
    #[serde(default)]
    draft: bool,
}

async fn create_letter(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    headers: HeaderMap,
    ApiJson(input): ApiJson<LetterInput>,
) -> ApiResult<Json<Letter>> {
    let id = request_key(&headers)?;
    let body = text(&input.body, 4000, true)?;
    let receiver = if input.draft {
        None
    } else {
        Some(partner(&state.db, auth.couple_id, auth.user_id).await?)
    };
    let mut tx = state.db.begin().await?;
    let created = sqlx::query("INSERT INTO letters(id,couple_id,sender_id,receiver_id,body,sent_at)
        VALUES($1,$2,$3,$4,$5,CASE WHEN $4::uuid IS NOT NULL THEN clock_timestamp() END) ON CONFLICT(id) DO NOTHING")
        .bind(id).bind(auth.couple_id).bind(auth.user_id).bind(receiver).bind(body).execute(&mut *tx).await?;
    if let Some(receiver) = receiver.filter(|_| created.rows_affected() != 0) {
        pair_event(&mut tx, &auth, receiver, "letter", id).await?;
    }
    let result = letter_row(&mut tx, &auth, id).await?;
    if !result.mine {
        return Err(ApiError::not_found());
    }
    tx.commit().await?;
    if result.sent_at.is_some() {
        state
            .realtime
            .change(auth.couple_id, "letter.updated", Some(id), None);
    } else {
        state
            .realtime
            .change_user(auth.couple_id, auth.user_id, "letter.updated");
    }
    Ok(Json(result))
}

async fn edit_draft(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
    ApiJson(input): ApiJson<LetterInput>,
) -> ApiResult<StatusCode> {
    let body = text(&input.body, 4000, true)?;
    let changed = sqlx::query("UPDATE letters SET body=$4 WHERE id=$1 AND couple_id=$2 AND sender_id=$3 AND sent_at IS NULL")
        .bind(id).bind(auth.couple_id).bind(auth.user_id).bind(body).execute(&state.db).await?;
    if changed.rows_affected() == 0 {
        return Err(ApiError::not_found());
    }
    state
        .realtime
        .change_user(auth.couple_id, auth.user_id, "letter.updated");
    Ok(StatusCode::NO_CONTENT)
}

async fn send_draft(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Letter>> {
    let receiver = partner(&state.db, auth.couple_id, auth.user_id).await?;
    let mut tx = state.db.begin().await?;
    let sent = sqlx::query("UPDATE letters SET sent_at=clock_timestamp(),receiver_id=$4 WHERE id=$1 AND couple_id=$2 AND sender_id=$3 AND sent_at IS NULL")
        .bind(id).bind(auth.couple_id).bind(auth.user_id).bind(receiver).execute(&mut *tx).await?;
    if sent.rows_affected() != 0 {
        pair_event(&mut tx, &auth, receiver, "letter", id).await?;
    }
    let result = letter_row(&mut tx, &auth, id).await?;
    if !result.mine {
        return Err(ApiError::not_found());
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "letter.updated", Some(id), None);
    Ok(Json(result))
}

async fn open_letter(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<Letter>> {
    let mut tx = state.db.begin().await?;
    let opened = sqlx::query("UPDATE letters SET opened_at=coalesce(opened_at,clock_timestamp()) WHERE id=$1 AND couple_id=$2 AND receiver_id=$3 AND sent_at IS NOT NULL")
        .bind(id).bind(auth.couple_id).bind(auth.user_id).execute(&mut *tx).await?;
    if opened.rows_affected() == 0 {
        return Err(ApiError::not_found());
    }
    let result = letter_row(&mut tx, &auth, id).await?;
    tx.commit().await?;
    state
        .realtime
        .change_user(auth.couple_id, auth.user_id, "letter.updated");
    Ok(Json(result))
}

async fn delete_letter(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    let sent: Option<Option<DateTime<Utc>>> = sqlx::query_scalar(
        "DELETE FROM letters WHERE id=$1 AND couple_id=$2 AND sender_id=$3 RETURNING sent_at",
    )
    .bind(id)
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(sent) = sent else {
        return Err(ApiError::not_found());
    };
    sqlx::query("DELETE FROM notifications WHERE couple_id=$1 AND kind='letter' AND entity_id=$2")
        .bind(auth.couple_id)
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if sent.is_some() {
        state
            .realtime
            .change(auth.couple_id, "letter.updated", Some(id), None);
    } else {
        state
            .realtime
            .change_user(auth.couple_id, auth.user_id, "letter.updated");
    }
    Ok(StatusCode::NO_CONTENT)
}
