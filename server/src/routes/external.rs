use axum::extract::State;
use axum::Json;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sqlx::types::Json as SqlJson;

use crate::auth::ExternalApiAuth;
use crate::error::AppError;
use crate::AppState;

/// GET /api/v1/external/systems — flat inventory list for third-party services.
pub async fn systems(
    State(state): State<AppState>,
    _auth: ExternalApiAuth,
) -> Result<Json<Vec<Value>>, AppError> {
    let sql = format!("{} ORDER BY t.seq_id ASC", crate::db::SYSTEMS_SNAPSHOT_SELECT);
    let rows: Vec<SqlJson<Value>> = sqlx::query_scalar(&sql).fetch_all(&state.pool).await?;
    Ok(Json(rows.iter().map(|r| project(&r.0)).collect()))
}

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(|x| x.as_str()).filter(|x| !x.is_empty())
}

fn first(v: &Value, k: &str) -> Value {
    v.get(k)
        .and_then(|a| a.as_array())
        .and_then(|a| a.first())
        .and_then(|x| x.as_str())
        .map(|x| Value::String(x.to_string()))
        .unwrap_or(Value::Null)
}

fn gb(v: &Value, k: &str) -> Value {
    match v.get(k).and_then(|x| x.as_i64()) {
        Some(n) if n > 0 => Value::String(format!("{:.2} GB", n as f64 / 1024f64.powi(3))),
        _ => Value::Null,
    }
}

fn ts(v: &Value, k: &str) -> Value {
    s(v, k)
        .and_then(|x| x.parse::<DateTime<Utc>>().ok())
        .map(|d| Value::String(format!("{}+00", d.format("%Y-%m-%d %H:%M:%S%.6f"))))
        .unwrap_or(Value::Null)
}

fn project(v: &Value) -> Value {
    let mut os = s(v, "os_name").unwrap_or("").to_string();
    if let Some(b) = s(v, "os_build") { os.push_str(&format!(" (Build {})", b)); }
    let arch = s(v, "os_arch").unwrap_or("");
    let updated = if ts(v, "reported_at").is_null() { ts(v, "last_seen") } else { ts(v, "reported_at") };

    json!({
        "id": v.get("seq_id").cloned().unwrap_or(Value::Null),
        "computer_name": v.get("computer_name").cloned().unwrap_or(Value::Null),
        // The agent does not report DHCP/static; the consuming app requires a value.
        "ip_address_type": "DHCP",
        "ip_address": first(v, "ip_addresses"),
        "mac_address": first(v, "mac_addresses").as_str().map(|m| Value::String(m.to_uppercase())).unwrap_or(Value::Null),
        "console_username": v.get("console_user").cloned().unwrap_or(Value::Null),
        "operating_system": if os.is_empty() { Value::Null } else { Value::String(os) },
        "x64_os": arch.contains("64"),
        "processor": v.get("cpu_model").cloned().unwrap_or(Value::Null),
        "ram": gb(v, "ram_bytes"),
        "motherboard_name": v.get("motherboard").cloned().unwrap_or(Value::Null),
        "hard_disk": gb(v, "main_storage_size"),
        "updated_at": updated,
    })
}
