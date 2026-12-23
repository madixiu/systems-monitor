use axum::extract::{Path, State};
use axum::Json;
use base64::Engine;
use pak_monitor_release::{Manifest, MAX_RELEASE_BYTES};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::types::Json as SqlJson;
use uuid::Uuid;

use crate::auth::{AgentAuth, ApiAuth, SessionAuth};
use crate::broadcast::SystemEvent;
use crate::error::AppError;
use crate::AppState;

#[derive(Deserialize)]
pub struct UploadRelease {
    manifest: Manifest,
    binary_base64: String,
}

pub async fn publish(
    State(state): State<AppState>,
    _admin: ApiAuth,
    session: SessionAuth,
    Json(request): Json<UploadRelease>,
) -> Result<Json<Value>, AppError> {
    let key = state.release_public_key.as_ref()
        .ok_or_else(|| AppError::BadRequest("release public key is not configured".into()))?;
    if request.binary_base64.len() > MAX_RELEASE_BYTES.div_ceil(3) * 4 {
        return Err(AppError::BadRequest("release is too large".into()));
    }
    let binary = base64::engine::general_purpose::STANDARD.decode(request.binary_base64)
        .map_err(|_| AppError::BadRequest("invalid release encoding".into()))?;
    request.manifest.verify(&binary, key)
        .map_err(|_| AppError::BadRequest("release signature or content is invalid".into()))?;
    let generation = i64::try_from(request.manifest.delegation.generation)
        .map_err(|_| AppError::BadRequest("signing key generation is too large".into()))?;
    let id = Uuid::new_v4();
    let mut tx = state.pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(73482911)").execute(&mut *tx).await?;
    let current: Option<(i64, String)> =
        sqlx::query_as("SELECT generation, public_key FROM release_signing_state WHERE singleton = true")
            .fetch_optional(&mut *tx).await?;
    if let Some((current_generation, current_key)) = current {
        if generation < current_generation ||
            (generation == current_generation && current_key != request.manifest.delegation.public_key) {
            return Err(AppError::BadRequest("signing key generation is stale or conflicts with an existing key".into()));
        }
        if generation > current_generation {
            sqlx::query(
                "UPDATE agent_update_jobs SET status = 'cancelled', detail = 'signing key rotated', updated_at = now() \
                 WHERE status IN ('queued', 'downloading')"
            ).execute(&mut *tx).await?;
        }
    }
    sqlx::query(
        "INSERT INTO release_signing_state (singleton, generation, public_key) VALUES (true, $1, $2) \
         ON CONFLICT (singleton) DO UPDATE SET generation = EXCLUDED.generation, public_key = EXCLUDED.public_key"
    ).bind(generation).bind(&request.manifest.delegation.public_key).execute(&mut *tx).await?;
    let result = sqlx::query(
        "INSERT INTO agent_releases (release_id, version, target, component, manifest, content, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)"
    ).bind(id).bind(&request.manifest.version).bind(&request.manifest.target)
        .bind(&request.manifest.component).bind(SqlJson(&request.manifest)).bind(binary).bind(&session.username)
        .execute(&mut *tx).await;
    if let Err(sqlx::Error::Database(error)) = &result {
        if error.is_unique_violation() {
            return Err(AppError::BadRequest("this version, target and component already exist".into()));
        }
    }
    result?;
    tx.commit().await?;
    tracing::info!(release_id = %id, user = %session.username, version = %request.manifest.version, target = %request.manifest.target, "release published");
    Ok(Json(json!({ "release_id": id })))
}

pub async fn list(
    State(state): State<AppState>,
    _admin: ApiAuth,
) -> Result<Json<Value>, AppError> {
    let rows: Vec<SqlJson<Value>> = sqlx::query_scalar(
        "SELECT jsonb_build_object('release_id', release_id, 'manifest', manifest, \
         'created_by', created_by, 'created_at', created_at) \
         FROM agent_releases ORDER BY created_at DESC"
    ).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "items": rows.into_iter().map(|SqlJson(value)| value).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
pub struct QueueUpdate { release_id: Uuid }

pub async fn queue(
    State(state): State<AppState>,
    _admin: ApiAuth,
    session: SessionAuth,
    Path(agent_id): Path<Uuid>,
    Json(request): Json<QueueUpdate>,
) -> Result<Json<Value>, AppError> {
    let mut tx = state.pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(73482911)").execute(&mut *tx).await?;
    let agent: Option<(Option<String>, Option<String>, Option<chrono::DateTime<chrono::Utc>>)> =
        sqlx::query_as("SELECT agent_version, update_target, revoked_at FROM agents WHERE agent_id = $1 FOR UPDATE")
            .bind(agent_id).fetch_optional(&mut *tx).await?;
    let (agent_version, target, revoked) = agent.ok_or(AppError::NotFound)?;
    if revoked.is_some() { return Err(AppError::BadRequest("agent is revoked".into())); }
    let target = target.ok_or_else(|| AppError::BadRequest("agent does not report update capability".into()))?;
    let release: Option<(String, String, String, i64, String)> =
        sqlx::query_as("SELECT version, target, component, (manifest->'delegation'->>'generation')::bigint, \
                        manifest->'delegation'->>'public_key' FROM agent_releases WHERE release_id = $1")
            .bind(request.release_id).fetch_optional(&mut *tx).await?;
    let (new_version, new_target, component, generation, public_key) = release.ok_or(AppError::NotFound)?;
    if component != "agent" {
        return Err(AppError::BadRequest("updater self-updates are disabled".into()));
    }
    let version = agent_version.ok_or_else(|| AppError::BadRequest("installed agent version is unknown".into()))?;
    let current: Option<(i64, String)> =
        sqlx::query_as("SELECT generation, public_key FROM release_signing_state WHERE singleton = true")
            .fetch_optional(&mut *tx).await?;
    if current != Some((generation, public_key)) {
        return Err(AppError::BadRequest("release uses a retired signing key".into()));
    }
    if target != new_target { return Err(AppError::BadRequest("release target does not match agent".into())); }
    if target == "windows-x86" {
        return Err(AppError::BadRequest("Windows x86 updates are disabled pending testing".into()));
    }
    let newer = pak_monitor_release::is_newer(&version, &new_version)
        .map_err(|_| AppError::BadRequest("agent or release version is invalid".into()))?;
    if !newer { return Err(AppError::BadRequest("release must be newer than the installed agent".into())); }
    let job_id = Uuid::new_v4();
    let result = sqlx::query(
        "INSERT INTO agent_update_jobs (job_id, agent_id, release_id, status, requested_by) VALUES ($1, $2, $3, 'queued', $4)"
    ).bind(job_id).bind(agent_id).bind(request.release_id).bind(&session.username).execute(&mut *tx).await;
    if let Err(sqlx::Error::Database(error)) = &result {
        if error.is_unique_violation() { return Err(AppError::BadRequest("agent already has an active update".into())); }
    }
    result?;
    tx.commit().await?;
    let _ = state.tx.send(SystemEvent::UpdateRequested { agent_id, job_id });
    tracing::info!(%job_id, %agent_id, user = %session.username, "agent update queued");
    Ok(Json(json!({ "job_id": job_id, "status": "queued" })))
}

pub async fn jobs(
    State(state): State<AppState>,
    _admin: ApiAuth,
    Path(agent_id): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    let rows: Vec<SqlJson<Value>> = sqlx::query_scalar(
        "SELECT jsonb_build_object('job_id', j.job_id, 'release_id', j.release_id, 'status', j.status, \
         'detail', j.detail, 'requested_by', j.requested_by, 'created_at', j.created_at, \
         'updated_at', j.updated_at, 'version', r.version, 'target', r.target, 'component', r.component) \
         FROM agent_update_jobs j JOIN agent_releases r ON r.release_id = j.release_id \
         WHERE j.agent_id = $1 ORDER BY j.created_at DESC LIMIT 100"
    ).bind(agent_id).fetch_all(&state.pool).await?;
    Ok(Json(json!({ "items": rows.into_iter().map(|SqlJson(value)| value).collect::<Vec<_>>() })))
}

pub async fn pending(
    State(state): State<AppState>,
    auth: AgentAuth,
) -> Result<Json<Value>, AppError> {
    let row: Option<(Uuid, String, String, String, String)> = sqlx::query_as(
        "SELECT j.job_id, j.status, r.component, r.version, r.target \
         FROM agent_update_jobs j JOIN agent_releases r ON r.release_id = j.release_id \
         WHERE j.agent_id = $1 AND j.status IN ('queued', 'downloading', 'installing') \
         ORDER BY j.created_at LIMIT 1"
    ).bind(auth.agent_id).fetch_optional(&state.pool).await?;
    let item = row.map(|(job_id, status, component, version, target)| {
        json!({ "job_id": job_id, "status": status, "component": component, "version": version, "target": target })
    }).unwrap_or_else(|| json!({ "job_id": null, "status": null, "component": null, "version": null, "target": null }));
    Ok(Json(item))
}

pub async fn download(
    State(state): State<AppState>,
    auth: AgentAuth,
    Path(job_id): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    let row: Option<(SqlJson<Manifest>, Vec<u8>)> = sqlx::query_as(
        "SELECT r.manifest, r.content FROM agent_update_jobs j JOIN agent_releases r ON r.release_id = j.release_id \
         WHERE j.job_id = $1 AND j.agent_id = $2 AND j.status = 'downloading'"
    ).bind(job_id).bind(auth.agent_id).fetch_optional(&state.pool).await?;
    let (SqlJson(manifest), binary) = row.ok_or(AppError::NotFound)?;
    Ok(Json(json!({
        "manifest": manifest,
        "binary_base64": base64::engine::general_purpose::STANDARD.encode(binary)
    })))
}

#[derive(Deserialize)]
pub struct UpdateStatus { status: String, detail: Option<String> }

pub async fn update_status(
    State(state): State<AppState>,
    auth: AgentAuth,
    Path(job_id): Path<Uuid>,
    Json(request): Json<UpdateStatus>,
) -> Result<Json<Value>, AppError> {
    if request.detail.as_ref().is_some_and(|detail| detail.len() > 1024) {
        return Err(AppError::BadRequest("update detail too long".into()));
    }
    let result = sqlx::query(
        "UPDATE agent_update_jobs SET status = $3, detail = $4, updated_at = now() \
         WHERE job_id = $1 AND agent_id = $2 AND (status = $3 OR \
           (status = 'queued' AND $3 IN ('downloading', 'failed')) OR \
           (status = 'downloading' AND $3 IN ('installing', 'failed')) OR \
           (status = 'installing' AND $3 IN ('succeeded', 'failed', 'rolled_back')))"
    ).bind(job_id).bind(auth.agent_id).bind(&request.status).bind(&request.detail)
        .execute(&state.pool).await?;
    if result.rows_affected() == 0 { return Err(AppError::BadRequest("invalid update status transition".into())); }
    let _ = state.tx.send(SystemEvent::UpdateChanged { agent_id: auth.agent_id, job_id, status: request.status.clone() });
    tracing::info!(%job_id, agent_id = %auth.agent_id, status = %request.status, "agent update status changed");
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use pak_monitor_release::{Delegation, SigningKey};
    use tokio::sync::broadcast;

    #[sqlx::test]
    #[ignore = "requires a PostgreSQL test database"]
    async fn accepts_only_valid_signed_content(pool: sqlx::PgPool) {
        let key = SigningKey::generate(&mut rand::rngs::OsRng);
        let root = SigningKey::generate(&mut rand::rngs::OsRng);
        let delegation = Delegation::sign(&key.verifying_key(), 1, &root).unwrap();
        let mut binary = vec![0; 128];
        binary[..2].copy_from_slice(b"MZ");
        binary[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        binary[64..68].copy_from_slice(b"PE\0\0");
        binary[68..70].copy_from_slice(&0x8664u16.to_le_bytes());
        let manifest = Manifest::sign("0.3.0".into(), "windows-x64".into(), "agent".into(), &binary, delegation, &key).unwrap();
        let (tx, _) = broadcast::channel(16);
        let state = AppState { pool, tx, dashboard_origin: "https://systems-monitor.pak".into(),
            login_limit: std::sync::Arc::new(tokio::sync::Semaphore::new(4)),
            release_public_key: Some(root.verifying_key()) };
        let session = || SessionAuth { username: "admin".into(), role: "admin".into(), session_hash: "test".into() };
        let encoded = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        let invalid = publish(State(state.clone()), ApiAuth, session(), Json(UploadRelease {
            manifest: manifest.clone(), binary_base64: encoded(b"tampered"),
        })).await;
        assert!(matches!(invalid, Err(AppError::BadRequest(_))));
        let accepted = publish(State(state.clone()), ApiAuth, session(), Json(UploadRelease {
            manifest: manifest.clone(), binary_base64: encoded(&binary),
        })).await;
        assert!(accepted.is_ok());
        let duplicate = publish(State(state.clone()), ApiAuth, session(), Json(UploadRelease {
            manifest, binary_base64: encoded(&binary),
        })).await;
        assert!(matches!(duplicate, Err(AppError::BadRequest(_))));
        let second = SigningKey::generate(&mut rand::rngs::OsRng);
        let second_delegation = Delegation::sign(&second.verifying_key(), 2, &root).unwrap();
        let second_manifest = Manifest::sign("0.4.0".into(), "windows-x64".into(), "agent".into(), &binary, second_delegation, &second).unwrap();
        assert!(publish(State(state.clone()), ApiAuth, session(), Json(UploadRelease {
            manifest: second_manifest, binary_base64: encoded(&binary),
        })).await.is_ok());
        let stale_delegation = Delegation::sign(&key.verifying_key(), 1, &root).unwrap();
        let stale = Manifest::sign("0.5.0".into(), "windows-x64".into(), "agent".into(), &binary, stale_delegation, &key).unwrap();
        assert!(matches!(publish(State(state.clone()), ApiAuth, session(), Json(UploadRelease {
            manifest: stale, binary_base64: encoded(&binary),
        })).await, Err(AppError::BadRequest(_))));
        let list = list(State(state), ApiAuth).await.unwrap().0;
        assert_eq!(list["items"].as_array().unwrap().len(), 2);
        assert!(list["items"][0].get("content").is_none());
    }

    #[sqlx::test]
    #[ignore = "requires a PostgreSQL test database"]
    async fn queues_compatible_updates_and_isolates_agent_jobs(pool: sqlx::PgPool) {
        let key = SigningKey::generate(&mut rand::rngs::OsRng);
        let root = SigningKey::generate(&mut rand::rngs::OsRng);
        let delegation = Delegation::sign(&key.verifying_key(), 1, &root).unwrap();
        let mut binary = vec![0; 128];
        binary[..2].copy_from_slice(b"MZ");
        binary[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        binary[64..68].copy_from_slice(b"PE\0\0");
        binary[68..70].copy_from_slice(&0x8664u16.to_le_bytes());
        let manifest = Manifest::sign("0.3.0".into(), "windows-x64".into(), "agent".into(), &binary, delegation, &key).unwrap();
        let (tx, _) = broadcast::channel(16);
        let state = AppState { pool: pool.clone(), tx, dashboard_origin: "https://systems-monitor.pak".into(),
            login_limit: std::sync::Arc::new(tokio::sync::Semaphore::new(4)),
            release_public_key: Some(root.verifying_key()) };
        let session = || SessionAuth { username: "admin".into(), role: "admin".into(), session_hash: "test".into() };
        let release_id = publish(State(state.clone()), ApiAuth, session(), Json(UploadRelease {
            manifest, binary_base64: base64::engine::general_purpose::STANDARD.encode(&binary),
        })).await.unwrap().0["release_id"].as_str().unwrap().parse().unwrap();
        let agent_id = Uuid::new_v4();
        sqlx::query("INSERT INTO agents (agent_id, token_hash, agent_version, update_target) VALUES ($1, 'job-token', '0.2.0', 'windows-x64')")
            .bind(agent_id).execute(&pool).await.unwrap();
        let response = queue(State(state.clone()), ApiAuth, session(), Path(agent_id), Json(QueueUpdate { release_id }))
            .await.unwrap().0;
        let job_id: Uuid = response["job_id"].as_str().unwrap().parse().unwrap();
        assert!(matches!(queue(State(state.clone()), ApiAuth, session(), Path(agent_id), Json(QueueUpdate { release_id })).await, Err(AppError::BadRequest(_))));
        assert_eq!(pending(State(state.clone()), AgentAuth { agent_id }).await.unwrap().0["job_id"], job_id.to_string());
        let other_id = Uuid::new_v4();
        assert!(matches!(download(State(state.clone()), AgentAuth { agent_id: other_id }, Path(job_id)).await, Err(AppError::NotFound)));
        let _ = update_status(State(state.clone()), AgentAuth { agent_id }, Path(job_id),
            Json(UpdateStatus { status: "downloading".into(), detail: None })).await.unwrap();
        assert!(download(State(state.clone()), AgentAuth { agent_id }, Path(job_id)).await.is_ok());
        assert!(matches!(update_status(State(state.clone()), AgentAuth { agent_id }, Path(job_id),
            Json(UpdateStatus { status: "succeeded".into(), detail: None })).await, Err(AppError::BadRequest(_))));
        let _ = update_status(State(state.clone()), AgentAuth { agent_id }, Path(job_id),
            Json(UpdateStatus { status: "installing".into(), detail: None })).await.unwrap();
        let installing = pending(State(state.clone()), AgentAuth { agent_id }).await.unwrap().0;
        assert_eq!(installing["job_id"], job_id.to_string());
        assert_eq!(installing["status"], "installing");
        assert_eq!(installing["component"], "agent");
        assert_eq!(installing["version"], "0.3.0");
        assert_eq!(installing["target"], "windows-x64");
        let _ = update_status(State(state.clone()), AgentAuth { agent_id }, Path(job_id),
            Json(UpdateStatus { status: "rolled_back".into(), detail: Some("startup failed".into()) })).await.unwrap();
        assert!(pending(State(state.clone()), AgentAuth { agent_id }).await.unwrap().0["job_id"].is_null());
        let queued = queue(State(state.clone()), ApiAuth, session(), Path(agent_id), Json(QueueUpdate { release_id }))
            .await.unwrap().0;
        let queued_id: Uuid = queued["job_id"].as_str().unwrap().parse().unwrap();
        let next_key = SigningKey::generate(&mut rand::rngs::OsRng);
        let next_delegation = Delegation::sign(&next_key.verifying_key(), 2, &root).unwrap();
        let next_manifest = Manifest::sign("0.4.0".into(), "windows-x64".into(), "agent".into(), &binary, next_delegation, &next_key).unwrap();
        let _ = publish(State(state.clone()), ApiAuth, session(), Json(UploadRelease {
            manifest: next_manifest, binary_base64: base64::engine::general_purpose::STANDARD.encode(&binary),
        })).await.unwrap();
        assert!(pending(State(state.clone()), AgentAuth { agent_id }).await.unwrap().0["job_id"].is_null());
        let (status,): (String,) = sqlx::query_as("SELECT status FROM agent_update_jobs WHERE job_id = $1")
            .bind(queued_id).fetch_one(&pool).await.unwrap();
        assert_eq!(status, "cancelled");

        let updater_delegation = Delegation::sign(&next_key.verifying_key(), 2, &root).unwrap();
        let updater_manifest = Manifest::sign("0.4.0".into(), "windows-x64".into(), "updater".into(), &binary, updater_delegation, &next_key).unwrap();
        let updater_release: Uuid = publish(State(state.clone()), ApiAuth, session(), Json(UploadRelease {
            manifest: updater_manifest, binary_base64: base64::engine::general_purpose::STANDARD.encode(&binary),
        })).await.unwrap().0["release_id"].as_str().unwrap().parse().unwrap();
        sqlx::query("UPDATE agents SET updater_version = '0.1.0' WHERE agent_id = $1")
            .bind(agent_id).execute(&pool).await.unwrap();
        let updater_job = queue(State(state.clone()), ApiAuth, session(), Path(agent_id), Json(QueueUpdate { release_id: updater_release })).await;
        assert!(matches!(updater_job, Err(AppError::BadRequest(message)) if message.contains("self-updates are disabled")));

        binary[68..70].copy_from_slice(&0x014cu16.to_le_bytes());
        let x86_delegation = Delegation::sign(&next_key.verifying_key(), 2, &root).unwrap();
        let x86_manifest = Manifest::sign("0.4.0".into(), "windows-x86".into(), "agent".into(), &binary, x86_delegation, &next_key).unwrap();
        let x86_release: Uuid = publish(State(state.clone()), ApiAuth, session(), Json(UploadRelease {
            manifest: x86_manifest, binary_base64: base64::engine::general_purpose::STANDARD.encode(&binary),
        })).await.unwrap().0["release_id"].as_str().unwrap().parse().unwrap();
        let x86_agent = Uuid::new_v4();
        sqlx::query("INSERT INTO agents (agent_id, token_hash, agent_version, update_target) VALUES ($1, 'x86-job-token', '0.2.0', 'windows-x86')")
            .bind(x86_agent).execute(&pool).await.unwrap();
        let result = queue(State(state), ApiAuth, session(), Path(x86_agent), Json(QueueUpdate { release_id: x86_release })).await;
        assert!(matches!(result, Err(AppError::BadRequest(message)) if message.contains("x86 updates are disabled")));
    }
}
