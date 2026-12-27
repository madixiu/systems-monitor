use chrono::{DateTime, Utc};
use futures::{stream, StreamExt};
use std::net::IpAddr;
use std::time::Duration;
use uuid::Uuid;

use crate::broadcast::SystemEvent;
use crate::error::AppError;
use crate::AppState;

pub struct PingResult {
    pub reachable: bool,
    pub latency: Option<String>,
    pub checked_at: DateTime<Utc>,
}

pub async fn monitor(state: AppState) {
    loop {
        let systems = due_systems(&state.pool).await;
        match systems {
            Ok(systems) => {
                stream::iter(systems).for_each_concurrent(16, |(agent_id, address, last_seen)| {
                    let state = &state;
                    async move {
                        match address.parse() {
                            Ok(ip) => {
                                if let Err(error) = check_and_record(state, agent_id, ip, Some(last_seen)).await {
                                    tracing::warn!(%agent_id, ?error, "automatic ping failed");
                                }
                            }
                            Err(error) => tracing::error!(%agent_id, %error, "invalid recorded IP address"),
                        }
                    }
                }).await;
            }
            Err(error) => tracing::error!(%error, "failed to load systems for automatic ping"),
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
}

async fn due_systems(pool: &sqlx::PgPool) -> Result<Vec<(Uuid, String, DateTime<Utc>)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT agent_id, host(ip_addresses[1]), last_seen FROM systems \
         WHERE last_seen < now() - interval '5 minutes' AND ip_addresses[1] IS NOT NULL \
         AND (ping_checked_at IS NULL OR ping_checked_at < now() - interval '1 minute') \
         ORDER BY ping_checked_at NULLS FIRST"
    )
    .fetch_all(pool)
    .await
}

pub async fn check_and_record(
    state: &AppState,
    agent_id: Uuid,
    ip: IpAddr,
    expected_last_seen: Option<DateTime<Utc>>,
) -> Result<PingResult, AppError> {
    let checked_at = Utc::now();
    let mut command = tokio::process::Command::new("ping");
    command.kill_on_drop(true).env("LC_ALL", "C");
    #[cfg(target_os = "windows")]
    command.args(["-n", "1", "-w", "3000"]);
    #[cfg(not(target_os = "windows"))]
    command.args(["-n", "-c", "1", "-W", "3"]);
    command.arg(ip.to_string());
    let (reachable, latency) = match tokio::time::timeout(Duration::from_secs(4), command.output()).await {
        Ok(Ok(output)) if output.status.success() => {
            (true, ping_latency(&String::from_utf8_lossy(&output.stdout)))
        }
        Ok(Ok(output)) if output.status.code() == Some(1) => (false, None),
        Ok(Ok(output)) => {
            tracing::error!(status = %output.status, stderr = %String::from_utf8_lossy(&output.stderr), "ping failed");
            return Err(AppError::Internal("ping failed".into()));
        }
        Ok(Err(error)) => {
            tracing::error!(%error, "failed to run ping");
            return Err(AppError::Internal("unable to run ping".into()));
        }
        Err(_) => (false, None),
    };
    record_result(state, agent_id, ip, reachable, checked_at, expected_last_seen).await?;
    Ok(PingResult { reachable, latency, checked_at })
}

async fn record_result(
    state: &AppState,
    agent_id: Uuid,
    ip: IpAddr,
    reachable: bool,
    checked_at: DateTime<Utc>,
    expected_last_seen: Option<DateTime<Utc>>,
) -> Result<(), sqlx::Error> {
    let address = ip.to_string();
    let updated = sqlx::query(
        "UPDATE systems SET ping_reachable = $2, ping_checked_at = $3, ping_address = $4 \
         WHERE agent_id = $1 AND host(ip_addresses[1]) = $4 \
         AND (ping_checked_at IS NULL OR ping_checked_at < $3) \
         AND ($5::timestamptz IS NULL OR last_seen = $5)"
    )
    .bind(agent_id).bind(reachable).bind(checked_at).bind(&address)
    .bind(expected_last_seen)
    .execute(&state.pool).await?;
    if updated.rows_affected() != 0 {
        let _ = state.tx.send(SystemEvent::Ping { agent_id, reachable, checked_at, address });
    }
    Ok(())
}

pub fn ping_latency(output: &str) -> Option<String> {
    let start = output.find("time=")
        .map(|index| index + 5)
        .or_else(|| output.find("time<").map(|index| index + 5))?;
    let value = output[start..].trim_start().split_whitespace().next()?;
    let value = value.trim_end_matches("ms");
    value.parse::<f64>().ok()?;
    Some(format!("{}{} ms", if output.as_bytes()[start - 1] == b'<' { "<" } else { "" }, value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::broadcast;

    #[sqlx::test]
    #[ignore = "requires a PostgreSQL test database"]
    async fn stale_checks_are_scheduled_and_results_respect_newer_observations(pool: sqlx::PgPool) {
        let stale = Uuid::new_v4();
        let fresh = Uuid::new_v4();
        let no_address = Uuid::new_v4();
        for id in [stale, fresh, no_address] {
            sqlx::query("INSERT INTO agents (agent_id, token_hash) VALUES ($1, $2)")
                .bind(id).bind(id.to_string()).execute(&pool).await.unwrap();
        }
        sqlx::query(
            "INSERT INTO systems (agent_id, computer_name, last_seen, ip_addresses) VALUES \
             ($1, 'stale', now() - interval '6 minutes', ARRAY['127.0.0.1'::inet]), \
             ($2, 'fresh', now() - interval '4 minutes', ARRAY['127.0.0.1'::inet]), \
             ($3, 'no-address', now() - interval '6 minutes', NULL)"
        ).bind(stale).bind(fresh).bind(no_address).execute(&pool).await.unwrap();
        let (tx, mut rx) = broadcast::channel(16);
        let state = AppState {
            pool, tx, dashboard_origin: "https://example.test".into(),
            login_limit: std::sync::Arc::new(tokio::sync::Semaphore::new(4)), release_public_key: None,
        };
        let due = due_systems(&state.pool).await.unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].0, stale);
        let seen = due[0].2;
        let ip = "127.0.0.1".parse().unwrap();
        let checked_at = Utc::now();
        record_result(&state, stale, ip, false, checked_at, Some(seen)).await.unwrap();
        assert!(matches!(rx.try_recv(), Ok(SystemEvent::Ping { reachable: false, .. })));
        assert!(due_systems(&state.pool).await.unwrap().is_empty());
        record_result(&state, stale, ip, true, checked_at - chrono::Duration::seconds(1), None).await.unwrap();
        assert!(rx.try_recv().is_err());
        sqlx::query("UPDATE systems SET last_seen = now() WHERE agent_id = $1")
            .bind(stale).execute(&state.pool).await.unwrap();
        record_result(&state, stale, ip, true, checked_at + chrono::Duration::seconds(1), Some(seen)).await.unwrap();
        assert!(rx.try_recv().is_err());
        let snapshot: (Option<bool>,) = sqlx::query_as("SELECT ping_reachable FROM systems WHERE agent_id = $1")
            .bind(stale).fetch_one(&state.pool).await.unwrap();
        assert_eq!(snapshot.0, Some(false));
    }
}
