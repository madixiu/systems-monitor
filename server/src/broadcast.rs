use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind")]
pub enum SystemEvent {
    #[serde(rename = "ping")]
    Ping {
        agent_id: Uuid,
        reachable: bool,
        checked_at: chrono::DateTime<chrono::Utc>,
        address: String,
    },
    #[serde(rename = "update_requested")]
    UpdateRequested {
        agent_id: Uuid,
        job_id: Uuid,
    },
    #[serde(rename = "update_changed")]
    UpdateChanged {
        agent_id: Uuid,
        job_id: Uuid,
        status: String,
    },
    #[serde(rename = "refresh_requested")]
    RefreshRequested {
        agent_id: Uuid,
        generation: i64,
    },
    #[serde(rename = "ingest")]
    Ingest {
        agent_id: Uuid,
        system: Value,
    },
    #[serde(rename = "heartbeat")]
    Heartbeat {
        agent_id: Uuid,
        last_seen: chrono::DateTime<chrono::Utc>,
        heartbeat_at: chrono::DateTime<chrono::Utc>,
        console_user: Option<String>,
        console_user_logged_in: Option<bool>,
        uptime_secs: Option<i64>,
        last_boot: Option<chrono::DateTime<chrono::Utc>>,
        agent_version: Option<String>,
        agent_update_target: Option<String>,
        updater_version: Option<String>,
    },
}