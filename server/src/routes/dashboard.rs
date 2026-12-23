use axum::extract::{Path, Query, State};
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::postgres::Postgres;
use sqlx::types::Json as SqlJson;
use sqlx::QueryBuilder;
use uuid::Uuid;

use crate::auth::ApiAuth;
use crate::error::AppError;
use crate::AppState;

#[derive(Debug, Deserialize, Default)]
pub struct ListParams {
    pub q: Option<String>,
    pub domain: Option<String>,
    pub os: Option<String>,
    pub maintenance: Option<String>,     // "true" | "false" | "any"
    pub live_state: Option<String>,      // "online" | "offline" | "maintenance" | "never"
    pub peripheral_kind: Option<String>,
    pub peripheral_name: Option<String>,
    pub sort: Option<String>,
    pub order: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

pub async fn list(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Query(p): Query<ListParams>,
) -> Result<Json<Value>, AppError> {
    let limit = p.limit.unwrap_or(500).clamp(1, 2000);
    let offset = p.offset.unwrap_or(0).max(0);

    let mut qb: QueryBuilder<Postgres> =
        QueryBuilder::new(format!("{} WHERE 1=1", crate::db::SYSTEMS_SNAPSHOT_SELECT));

    if let Some(q) = &p.q {
        let like = format!("%{}%", q);
        qb.push(" AND (s.computer_name ILIKE ");
        qb.push_bind(like.clone());
        qb.push(" OR s.fqdn ILIKE ");
        qb.push_bind(like.clone());
        qb.push(" OR array_to_string(s.ip_addresses, ',') ILIKE ");
        qb.push_bind(like);
        qb.push(")");
    }
    if let Some(d) = &p.domain { qb.push(" AND s.domain = "); qb.push_bind(d.clone()); }
    if let Some(o) = &p.os     { qb.push(" AND s.os_name ILIKE "); qb.push_bind(format!("%{}%", o)); }
    if let Some(m) = &p.maintenance {
        if m == "true"  { qb.push(" AND s.maintenance = TRUE"); }
        if m == "false" { qb.push(" AND s.maintenance = FALSE"); }
    }
    if let Some(ls) = &p.live_state {
        if ls != "any" { qb.push(" AND s.live_state = "); qb.push_bind(ls.clone()); }
    }
    let kind = p.peripheral_kind.as_deref().filter(|s| !s.is_empty());
    if let Some(kind) = kind {
        if !["printer", "monitor", "imaging"].contains(&kind) {
            return Err(AppError::BadRequest("invalid peripheral kind".into()));
        }
    }
    let name = p.peripheral_name.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if kind.is_some() || name.is_some() {
        qb.push(" AND EXISTS (SELECT 1 FROM system_peripherals p WHERE p.agent_id = s.agent_id");
        if let Some(kind) = kind {
            qb.push(" AND p.kind = ");
            qb.push_bind(kind.to_owned());
        }
        if let Some(name) = name {
            let escaped = name.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
            qb.push(" AND lower(p.name) LIKE lower(");
            qb.push_bind(format!("{escaped}%"));
            qb.push(") ESCAPE E'\\\\'");
        }
        qb.push(")");
    }

    let sort_col = match p.sort.as_deref() {
        Some("last_seen") => "s.last_seen",
        Some("disk_free") => "s.system_drive_free",
        Some("os")        => "s.os_name",
        _ => "s.computer_name",
    };
    let order = if p.order.as_deref() == Some("desc") { "DESC" } else { "ASC" };
    qb.push(format!(" ORDER BY {} {}", sort_col, order));
    qb.push(" LIMIT ");   qb.push_bind(limit);
    qb.push(" OFFSET ");  qb.push_bind(offset);

    let rows: Vec<SqlJson<Value>> = qb.build_query_scalar().fetch_all(&state.pool).await?;
    let items: Vec<Value> = rows.into_iter().map(|j| j.0).collect();

    Ok(Json(json!({
        "items": items,
        "count": items.len(),
        "limit": limit,
        "offset": offset,
    })))
}

pub async fn get_one(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Path(agent_id): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    let row: Option<SqlJson<Value>> = sqlx::query_scalar(
        &format!("{} WHERE s.agent_id = $1", crate::db::SYSTEMS_SNAPSHOT_SELECT)
    )
    .bind(agent_id)
    .fetch_optional(&state.pool)
    .await?;
    row.map(|SqlJson(v)| Json(v)).ok_or(AppError::NotFound)
}

pub async fn ping(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Path(agent_id): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    let address: Option<(Option<String>,)> =
        sqlx::query_as("SELECT host(ip_addresses[1]) FROM systems WHERE agent_id = $1")
            .bind(agent_id)
            .fetch_optional(&state.pool)
            .await?;
    let address = address.ok_or(AppError::NotFound)?.0
        .ok_or_else(|| AppError::BadRequest("system has no recorded IP address".into()))?;
    let ip: std::net::IpAddr = address.parse()
        .map_err(|_| AppError::Internal("invalid recorded IP address".into()))?;

    let mut command = tokio::process::Command::new("ping");
    command.kill_on_drop(true).env("LC_ALL", "C");
    #[cfg(target_os = "windows")]
    command.args(["-n", "1", "-w", "3000"]);
    #[cfg(not(target_os = "windows"))]
    command.args(["-n", "-c", "1", "-W", "3"]);
    command.arg(ip.to_string());
    let output = match tokio::time::timeout(std::time::Duration::from_secs(4), command.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => {
            tracing::error!(%error, "failed to run ping");
            return Err(AppError::Internal("unable to run ping".into()));
        }
        Err(_) => return Ok(Json(json!({ "address": address, "reachable": false, "latency": null }))),
    };
    if output.status.success() {
        let text = String::from_utf8_lossy(&output.stdout);
        Ok(Json(json!({ "address": address, "reachable": true, "latency": ping_latency(&text) })))
    } else if output.status.code() == Some(1) {
        Ok(Json(json!({ "address": address, "reachable": false, "latency": null })))
    } else {
        tracing::error!(status = %output.status, stderr = %String::from_utf8_lossy(&output.stderr), "ping failed");
        Err(AppError::Internal("ping failed".into()))
    }
}

fn ping_latency(output: &str) -> Option<String> {
    let start = output.find("time=")
        .map(|index| index + 5)
        .or_else(|| output.find("time<").map(|index| index + 5))?;
    let value = output[start..].trim_start().split_whitespace().next()?;
    let value = value.trim_end_matches("ms");
    value.parse::<f64>().ok()?;
    Some(format!("{}{} ms", if output.as_bytes()[start - 1] == b'<' { "<" } else { "" }, value))
}

#[cfg(test)]
mod ping_tests {
    use super::ping_latency;
    use super::*;
    use crate::auth::ApiAuth;
    use sqlx::PgPool;
    use tokio::sync::broadcast;

    #[test]
    fn parses_ping_latency_without_inventing_a_value() {
        assert_eq!(ping_latency("64 bytes: time=0.024 ms"), Some("0.024 ms".into()));
        assert_eq!(ping_latency("Reply: time<1ms TTL=128"), Some("<1 ms".into()));
        assert_eq!(ping_latency("Request timed out"), None);
    }

    #[sqlx::test]
    #[ignore = "requires a PostgreSQL test database"]
    async fn pings_only_a_recorded_system_address(pool: PgPool) {
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO agents (agent_id, token_hash) VALUES ($1, 'ping-test-token')")
            .bind(id).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO systems (agent_id, computer_name, ip_addresses) VALUES ($1, 'test', ARRAY['127.0.0.1'::inet])")
            .bind(id).execute(&pool).await.unwrap();
        let (tx, _) = broadcast::channel(16);
        let state = AppState { pool, tx, dashboard_origin: "https://systems-monitor.pak".into(), login_limit: std::sync::Arc::new(tokio::sync::Semaphore::new(4)), release_public_key: None };
        let result = tokio::time::timeout(std::time::Duration::from_secs(4), ping(State(state.clone()), ApiAuth, Path(id)))
            .await.unwrap().unwrap().0;
        assert_eq!(result["address"], "127.0.0.1");
        assert_eq!(result["reachable"], true);
        assert!(result["latency"].is_string());
        assert!(matches!(ping(State(state), ApiAuth, Path(Uuid::new_v4())).await, Err(AppError::NotFound)));
    }
}

pub async fn remove_system(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Path(agent_id): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    let mut tx = state.pool.begin().await?;
    let agent: Option<(Uuid,)> = sqlx::query_as(
        "SELECT agent_id FROM agents WHERE agent_id = $1 FOR UPDATE"
    )
    .bind(agent_id)
    .fetch_optional(&mut *tx)
    .await?;
    if agent.is_none() {
        return Err(AppError::NotFound);
    }

    let system: Option<(Uuid,)> = sqlx::query_as(
        "SELECT agent_id FROM systems WHERE agent_id = $1 FOR UPDATE"
    )
    .bind(agent_id)
    .fetch_optional(&mut *tx)
    .await?;
    if system.is_none() {
        return Err(AppError::NotFound);
    }

    sqlx::query(
        "UPDATE agents SET revoked_at = COALESCE(revoked_at, now()) WHERE agent_id = $1"
    )
    .bind(agent_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM systems WHERE agent_id = $1")
        .bind(agent_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    tracing::warn!(%agent_id, "system removed and agent token revoked");
    Ok(Json(json!({ "ok": true, "agent_revoked": true })))
}

pub async fn force_refresh(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Path(agent_id): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    let generation: Option<(i64,)> = sqlx::query_as(
        "UPDATE systems
         SET force_refresh = true,
             force_refresh_generation = force_refresh_generation + 1
         WHERE agent_id = $1
         RETURNING force_refresh_generation"
    )
        .bind(agent_id)
        .fetch_optional(&state.pool)
        .await?;
    let (generation,) = generation.ok_or(AppError::NotFound)?;
    let _ = state.tx.send(crate::broadcast::SystemEvent::RefreshRequested { agent_id, generation });
    Ok(Json(json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
pub struct MaintenanceReq { pub on: bool }

pub async fn set_maintenance(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Path(agent_id): Path<Uuid>,
    Json(req): Json<MaintenanceReq>,
) -> Result<Json<Value>, AppError> {
    let res = if req.on {
        sqlx::query("UPDATE systems SET maintenance = true, maintenance_since = now() WHERE agent_id = $1")
            .bind(agent_id).execute(&state.pool).await?
    } else {
        sqlx::query("UPDATE systems SET maintenance = false, maintenance_since = NULL WHERE agent_id = $1")
            .bind(agent_id).execute(&state.pool).await?
    };
    if res.rows_affected() == 0 { return Err(AppError::NotFound); }
    Ok(Json(json!({ "ok": true, "maintenance": req.on })))
}

#[derive(Debug, Deserialize)]
pub struct AddNoteReq { pub body: String, pub author: Option<String> }

pub async fn add_note(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Path(agent_id): Path<Uuid>,
    Json(req): Json<AddNoteReq>,
) -> Result<Json<Value>, AppError> {
    if req.body.trim().is_empty() {
        return Err(AppError::BadRequest("empty note".into()));
    }
    let (id,): (i64,) = sqlx::query_as(
        "INSERT INTO system_notes (agent_id, body, author) VALUES ($1, $2, $3) RETURNING id"
    )
    .bind(agent_id).bind(&req.body).bind(req.author.as_deref())
    .fetch_one(&state.pool).await?;
    Ok(Json(json!({ "id": id })))
}

pub async fn list_notes(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Path(agent_id): Path<Uuid>,
) -> Result<Json<Value>, AppError> {
    let rows: Vec<(i64, String, Option<String>, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, body, author, created_at FROM system_notes WHERE agent_id = $1 ORDER BY created_at DESC"
    )
    .bind(agent_id).fetch_all(&state.pool).await?;
    let items: Vec<Value> = rows.into_iter().map(|(id, body, author, created_at)| {
        json!({ "id": id, "body": body, "author": author, "created_at": created_at })
    }).collect();
    Ok(Json(json!({ "items": items })))
}

pub async fn stats(
    State(state): State<AppState>,
    _auth: ApiAuth,
) -> Result<Json<Value>, AppError> {
    let (online, offline, maintenance): (i64, i64, i64) = sqlx::query_as(
        "SELECT
           COUNT(*) FILTER (WHERE live_state = 'online')::bigint,
           COUNT(*) FILTER (WHERE live_state = 'offline')::bigint,
           COUNT(*) FILTER (WHERE maintenance = true)::bigint
         FROM systems_current"
    ).fetch_one(&state.pool).await?;
    Ok(Json(json!({
        "online": online,
        "offline": offline,
        "maintenance": maintenance,
        "total": online + offline,
    })))
}

pub async fn get_settings(
    State(state): State<AppState>,
    _auth: ApiAuth,
) -> Result<Json<Value>, AppError> {
    let rows: Vec<(String, Value)> = sqlx::query_as("SELECT key, value FROM settings")
        .fetch_all(&state.pool).await?;
    let mut out = serde_json::Map::new();
    for (k, v) in rows { out.insert(k, v); }
    Ok(Json(Value::Object(out)))
}

pub async fn put_settings(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Json(body): Json<Value>,
) -> Result<Json<Value>, AppError> {
    let obj = body.as_object()
        .ok_or(AppError::BadRequest("expected JSON object".into()))?;
    for (k, v) in obj {
        sqlx::query(
            "INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()"
        )
        .bind(k).bind(SqlJson(v))
        .execute(&state.pool).await?;
    }
    Ok(Json(json!({ "ok": true })))
}


use crate::auth::{generate_token, hash_token};

#[derive(Debug, Deserialize)]
pub struct CreateKeyReq {
    pub label: String,
}

pub async fn create_api_key(
    State(state): State<AppState>,
    _auth: ApiAuth,
    Json(req): Json<CreateKeyReq>,
) -> Result<Json<Value>, AppError> {
    if req.label.trim().is_empty() {
        return Err(AppError::BadRequest("label required".into()));
    }
    let key = generate_token();
    let hash = hash_token(&key);
    sqlx::query("INSERT INTO api_keys (key_hash, label) VALUES ($1, $2)")
        .bind(&hash)
        .bind(&req.label)
        .execute(&state.pool)
        .await?;
    tracing::info!(label = %req.label, "new api key issued");
    Ok(Json(json!({
        "key": key,
        "label": req.label,
        "note": "Save this now — it will not be shown again.",
    })))
}

pub async fn list_api_keys(
    State(state): State<AppState>,
    _auth: ApiAuth,
) -> Result<Json<Value>, AppError> {
    let rows: Vec<(String, chrono::DateTime<chrono::Utc>, Option<chrono::DateTime<chrono::Utc>>, Option<chrono::DateTime<chrono::Utc>>)> =
        sqlx::query_as(
            "SELECT label, created_at, last_used, revoked_at FROM api_keys ORDER BY created_at DESC"
        )
        .fetch_all(&state.pool)
        .await?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|(label, created_at, last_used, revoked_at)| {
            json!({
                "label": label,
                "created_at": created_at,
                "last_used": last_used,
                "revoked": revoked_at.is_some(),
            })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

// ---------- agent registry ----------

pub async fn list_agents(
    State(state): State<AppState>,
    _auth: ApiAuth,
) -> Result<Json<Value>, AppError> {
    let rows: Vec<(
        uuid::Uuid,                // agent_id
        Option<String>,            // computer_name (from agents row)
        chrono::DateTime<chrono::Utc>,  // enrolled_at
        Option<chrono::DateTime<chrono::Utc>>, // last_seen
        Option<chrono::DateTime<chrono::Utc>>, // revoked_at
    )> = sqlx::query_as(
        "SELECT agent_id, computer_name, enrolled_at, last_seen, revoked_at
         FROM agents ORDER BY enrolled_at DESC"
    )
    .fetch_all(&state.pool)
    .await?;

    let items: Vec<Value> = rows.into_iter().map(|(id, name, enrolled, last_seen, revoked)| {
        json!({
            "agent_id": id,
            "computer_name": name,
            "enrolled_at": enrolled,
            "last_seen": last_seen,
            "revoked": revoked.is_some(),
            "revoked_at": revoked,
        })
    }).collect();
    Ok(Json(json!({ "items": items })))
}

pub async fn revoke_agent(
    State(state): State<AppState>,
    _auth: ApiAuth,
    axum::extract::Path(agent_id): axum::extract::Path<uuid::Uuid>,
) -> Result<Json<Value>, AppError> {
    let res = sqlx::query(
        "UPDATE agents SET revoked_at = now() WHERE agent_id = $1 AND revoked_at IS NULL"
    )
    .bind(agent_id)
    .execute(&state.pool)
    .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    tracing::warn!(%agent_id, "agent token revoked");
    Ok(Json(json!({ "ok": true })))
}

pub async fn reinstate_agent(
    State(state): State<AppState>,
    _auth: ApiAuth,
    axum::extract::Path(agent_id): axum::extract::Path<uuid::Uuid>,
) -> Result<Json<Value>, AppError> {
    let res = sqlx::query(
        "UPDATE agents SET revoked_at = NULL WHERE agent_id = $1"
    )
    .bind(agent_id)
    .execute(&state.pool)
    .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound);
    }
    Ok(Json(json!({ "ok": true })))
}