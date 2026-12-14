use axum::{
    Json, Router,
    extract::State,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::{
    api::{ApiError, ApiJson, ApiResult, AppState, Auth, Mutation},
    common::pair_lock,
    security,
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/me/export", get(export))
        .route("/me/delete", post(delete_account))
        .route(
            "/couple/deletion",
            get(status).post(confirm_pair).delete(cancel_pair),
        )
}

async fn export(State(state): State<AppState>, auth: Auth) -> ApiResult<Response> {
    let report: String = sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'exported_at', now(), 'format_version', 1,
            'account', (SELECT jsonb_build_object('display_name',display_name,'login',login,'theme',theme,'created_at',created_at,'avatar_media_id',avatar_media_id)
                FROM users WHERE id=$1),
            'couple', (SELECT to_jsonb(c) FROM couples c WHERE c.id=$2),
            'events', coalesce((SELECT jsonb_agg(e ORDER BY e.starts_at) FROM events e WHERE e.couple_id=$2), '[]'::jsonb),
            'wishes', coalesce((SELECT jsonb_agg(w) FROM wishes w WHERE w.couple_id=$2), '[]'::jsonb),
            'memories', coalesce((SELECT jsonb_agg(to_jsonb(m) || jsonb_build_object('photos',
                coalesce((SELECT jsonb_agg('/api/v1/media/' || a.media_id::text ORDER BY a.sort_order)
                    FROM memory_media a WHERE a.memory_id=m.id AND a.couple_id=$2), '[]'::jsonb),
                'reactions', coalesce((SELECT jsonb_agg(jsonb_build_object('mine',r.user_id=$1,'reaction',r.reaction) ORDER BY (r.user_id=$1) DESC)
                    FROM memory_reactions r WHERE r.memory_id=m.id AND r.couple_id=$2), '[]'::jsonb),
                'comments', coalesce((SELECT jsonb_agg(jsonb_build_object('mine',c.author_id=$1,'body',c.body,'created_at',c.created_at) ORDER BY c.created_at,c.id)
                    FROM memory_comments c WHERE c.memory_id=m.id AND c.couple_id=$2), '[]'::jsonb)))
                FROM memories m WHERE m.couple_id=$2), '[]'::jsonb),
            'chat', coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'mine',c.author_id=$1,
                'body',c.body,'created_at',c.created_at,'reply_id',c.reply_id,'reactions',
                coalesce((SELECT jsonb_agg(jsonb_build_object('mine',r.user_id=$1,'reaction',r.reaction))
                    FROM chat_reactions r WHERE r.message_id=c.id), '[]'::jsonb),
                'media_url',CASE
                    WHEN m.kind='photo' THEN '/api/v1/media/' || m.id::text
                    WHEN m.id IS NOT NULL THEN '/api/v1/chat/videos/' || m.id::text END) ORDER BY c.sequence)
                FROM chat_messages c LEFT JOIN media m ON m.id=c.media_id WHERE c.couple_id=$2), '[]'::jsonb),
            'letters', coalesce((SELECT jsonb_agg(jsonb_build_object('id',id,'mine',sender_id=$1,'sent_at',sent_at,
                'body',CASE WHEN sender_id=$1 OR opened_at IS NOT NULL THEN body END))
                FROM letters WHERE couple_id=$2 AND (sender_id=$1 OR (receiver_id=$1 AND sent_at IS NOT NULL))), '[]'::jsonb),
            'answers', coalesce((SELECT jsonb_agg(jsonb_build_object('date',a.local_date,'prompt',p.prompt,'body',a.body,'mine',a.user_id=$1))
                FROM question_answers a JOIN daily_questions d USING (couple_id,local_date) JOIN questions p ON p.id=d.question_id
                WHERE a.couple_id=$2 AND (a.user_id=$1 OR (d.revealed_at IS NOT NULL AND EXISTS (
                    SELECT 1 FROM question_answers m WHERE m.couple_id=$2 AND m.local_date=a.local_date AND m.user_id=$1)))), '[]'::jsonb),
            'rituals', coalesce((SELECT jsonb_agg(jsonb_build_object('date',local_date,'choice',choice,'custom_text',custom_text))
                FROM ritual_choices WHERE couple_id=$2 AND user_id=$1), '[]'::jsonb),
            'moods', coalesce((SELECT jsonb_agg(m) FROM moods m WHERE m.couple_id=$2 AND m.expires_at>now()), '[]'::jsonb),
            'notifications', coalesce((SELECT jsonb_agg(n ORDER BY n.created_at DESC) FROM notifications n WHERE n.couple_id=$2 AND n.user_id=$1), '[]'::jsonb)
        )::text"
    ).bind(auth.user_id).bind(auth.couple_id).fetch_one(&state.db).await?;
    Ok((
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            ),
            (
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=only-us-export.json"),
            ),
        ],
        report,
    )
        .into_response())
}

#[derive(Serialize)]
struct Deletion {
    mine: bool,
    partner: bool,
    deleted: bool,
}

async fn confirmations(db: &mut PgConnection, auth: &Auth) -> ApiResult<Deletion> {
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM deletion_confirmations WHERE couple_id=$1 AND confirmed_at>now()-interval '24 hours'"
    ).bind(auth.couple_id).fetch_all(db).await?;
    Ok(Deletion {
        mine: rows.contains(&auth.user_id),
        partner: rows.iter().any(|id| *id != auth.user_id),
        deleted: false,
    })
}

async fn status(State(state): State<AppState>, auth: Auth) -> ApiResult<Json<Deletion>> {
    let mut db = state.db.acquire().await?;
    Ok(Json(confirmations(&mut db, &auth).await?))
}

#[derive(Deserialize)]
struct Password {
    password: String,
}

async fn verify(state: &AppState, auth: &Auth, password: String) -> ApiResult<String> {
    if password.len() > 512 {
        return Err(ApiError::forbidden());
    }
    let hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id=$1")
        .bind(auth.user_id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(ApiError::unauthorized)?;
    let checked_hash = hash.clone();
    let permit = state.password_permit()?;
    let valid = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        security::verify_password(&checked_hash, &password)
    })
    .await
    .map_err(|_| ApiError::internal())?;
    if !valid {
        return Err(ApiError::invalid("Проверьте пароль"));
    }
    Ok(hash)
}

async fn verify_fresh(db: &mut PgConnection, auth: &Auth, hash: String) -> ApiResult<()> {
    let valid: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users u JOIN sessions s ON s.user_id=u.id
        WHERE u.id=$1 AND u.password_hash=$2 AND s.id=$3 AND s.revoked_at IS NULL AND s.expires_at>now())")
        .bind(auth.user_id).bind(hash).bind(auth.session_id).fetch_one(db).await?;
    if !valid {
        return Err(ApiError::unauthorized());
    }
    Ok(())
}

async fn queue_media(db: &mut PgConnection, auth: &Auth, entire_pair: bool) -> ApiResult<()> {
    sqlx::query(
        "INSERT INTO media_erasure (id) SELECT id FROM media m WHERE m.couple_id=$1
        AND ($2 OR m.owner_id=$3 OR EXISTS (SELECT 1 FROM chat_messages c WHERE c.media_id=m.id))
        ON CONFLICT DO NOTHING",
    )
    .bind(auth.couple_id)
    .bind(entire_pair)
    .bind(auth.user_id)
    .execute(db)
    .await?;
    Ok(())
}

async fn confirm_pair(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<Password>,
) -> ApiResult<Response> {
    let hash = verify(&state, &auth, input.password).await?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    verify_fresh(&mut tx, &auth, hash).await?;
    let ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM couple_members WHERE couple_id=$1")
            .bind(auth.couple_id)
            .fetch_all(&mut *tx)
            .await?;
    if ids.len() != 2 {
        return Err(ApiError::conflict(
            "Удаление пары подтверждают два участника",
        ));
    }
    sqlx::query(
        "INSERT INTO deletion_confirmations(couple_id,user_id) VALUES($1,$2)
                ON CONFLICT(couple_id,user_id) DO UPDATE SET confirmed_at=now()",
    )
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .execute(&mut *tx)
    .await?;
    let mut status = confirmations(&mut tx, &auth).await?;
    if status.mine && status.partner {
        queue_media(&mut tx, &auth, true).await?;
        sqlx::query("DELETE FROM couples WHERE id=$1")
            .bind(auth.couple_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM users WHERE id=ANY($1)")
            .bind(ids)
            .execute(&mut *tx)
            .await?;
        status.deleted = true;
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "couple.updated", None, None);
    if status.deleted {
        if let Err(error) = crate::media::erase_queued(&state.db, &state.media).await {
            tracing::warn!(%error, "media erasure pending");
        }
        return Ok((state.session_cookie("", 0)?, Json(status)).into_response());
    }
    Ok(Json(status).into_response())
}

async fn cancel_pair(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
) -> ApiResult<StatusCode> {
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    sqlx::query("DELETE FROM deletion_confirmations WHERE couple_id=$1 AND user_id=$2")
        .bind(auth.couple_id)
        .bind(auth.user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "couple.updated", None, None);
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_account(
    State(state): State<AppState>,
    Mutation(auth): Mutation,
    ApiJson(input): ApiJson<Password>,
) -> ApiResult<Response> {
    let hash = verify(&state, &auth, input.password).await?;
    let mut tx = state.db.begin().await?;
    pair_lock(&mut tx, auth.couple_id).await?;
    verify_fresh(&mut tx, &auth, hash).await?;
    let members: i64 = sqlx::query_scalar("SELECT count(*) FROM couple_members WHERE couple_id=$1")
        .bind(auth.couple_id)
        .fetch_one(&mut *tx)
        .await?;
    queue_media(&mut tx, &auth, members == 1).await?;
    sqlx::query(
        "UPDATE media m SET purge_at=now() WHERE m.couple_id=$1 AND m.owner_id<>$2
        AND EXISTS (SELECT 1 FROM chat_messages c WHERE c.media_id=m.id)",
    )
    .bind(auth.couple_id)
    .bind(auth.user_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE wishes SET completed_by=NULL,done_at=NULL,version=version+1 WHERE couple_id=$1 AND completed_by=$2 AND created_by<>$2")
        .bind(auth.couple_id).bind(auth.user_id).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM users WHERE id=$1")
        .bind(auth.user_id)
        .execute(&mut *tx)
        .await?;
    if members == 1 {
        sqlx::query("DELETE FROM couples WHERE id=$1")
            .bind(auth.couple_id)
            .execute(&mut *tx)
            .await?;
    } else {
        sqlx::query("UPDATE couple_members SET slot=1 WHERE couple_id=$1")
            .bind(auth.couple_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM deletion_confirmations WHERE couple_id=$1")
            .bind(auth.couple_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM invites WHERE couple_id=$1")
            .bind(auth.couple_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    state
        .realtime
        .change(auth.couple_id, "couple.updated", None, None);
    if let Err(error) = crate::media::erase_queued(&state.db, &state.media).await {
        tracing::warn!(%error, "media erasure pending");
    }
    Ok((state.session_cookie("", 0)?, StatusCode::NO_CONTENT).into_response())
}
