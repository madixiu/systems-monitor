use anyhow::{Context, Result};
use reqwest::Client;
use serde_json::json;
use std::time::Duration;
use tokio::sync::watch;

use crate::config::Config;
use crate::state::State;
use crate::types::{EnrollResponse, HeartbeatResponse, Report};

#[derive(Clone)]
pub struct ReportClient {
    http: Client,
    base: String,
}

impl ReportClient {
    pub fn new(cfg: &Config) -> Result<Self> {
        let http = Client::builder()
            .timeout(Duration::from_secs(20))
            .build()?;
        Ok(Self { http, base: cfg.server.url.trim_end_matches('/').to_string() })
    }

    pub async fn enroll(&self, secret: &str) -> Result<State> {
        let hostname = std::env::var("COMPUTERNAME").unwrap_or_default();
        let resp = self.http
            .post(format!("{}/api/v1/agent/enroll", self.base))
            .bearer_auth(secret)
            .json(&json!({ "computer_name": hostname }))
            .send().await
            .context("enroll send")?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            anyhow::bail!("enroll failed {}: {}", status, body);
        }

        let body: EnrollResponse = resp.json().await.context("enroll parse")?;
        Ok(State {
            agent_id: body.agent_id,
            token: body.token,
            enrolled_at: chrono::Utc::now(),
            last_report_at: None,
        })
    }

    pub async fn heartbeat(&self, state: &State) -> Result<HeartbeatResponse> {
        let (user, uptime, update_target) = tokio::task::spawn_blocking(|| {
            (crate::collect::current_console_user(), crate::collect::uptime_secs(), Self::update_target())
        }).await.context("collect heartbeat observations")?;
        let session = match user {
            Ok(user) => Some(json!({ "user": user })),
            Err(error) => {
                tracing::warn!("collect heartbeat user: {error:#}");
                None
            }
        };
        let uptime_secs = match uptime {
            Ok(uptime) => Some(uptime),
            Err(error) => {
                tracing::warn!("collect heartbeat uptime: {error:#}");
                None
            }
        };
        let resp = self.http
            .post(format!("{}/api/v1/agent/heartbeat", self.base))
            .bearer_auth(&state.token)
            .json(&json!({ "agent_id": state.agent_id, "session": session, "uptime_secs": uptime_secs, "agent_version": env!("CARGO_PKG_VERSION"), "update_target": update_target }))
            .send().await
            .context("heartbeat send")?;

        if !resp.status().is_success() {
            let status = resp.status();
            anyhow::bail!("heartbeat {}", status);
        }
        Ok(resp.json().await.context("heartbeat parse")?)
    }

    #[cfg(target_os = "windows")]
    fn update_target() -> Option<&'static str> {
        use windows_service::service::{ServiceAccess, ServiceState};
        use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};
        if !cfg!(target_arch = "x86_64") { return None; }
        let result = (|| -> windows_service::Result<bool> {
            let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
            let service = manager.open_service("PakMonitorUpdater", ServiceAccess::QUERY_STATUS)?;
            Ok(service.query_status()?.current_state == ServiceState::Running)
        })();
        match result {
            Ok(true) => Some("windows-x64"),
            Ok(false) => None,
            Err(error) => {
                tracing::debug!("updater service unavailable: {error}");
                None
            }
        }
    }

    #[cfg(target_os = "linux")]
    fn update_target() -> Option<&'static str> { None }

    pub fn watch_refresh(&self, state: &State) -> (watch::Receiver<i64>, tokio::task::JoinHandle<()>) {
        let client = self.clone();
        let token = state.token.clone();
        let (tx, rx) = watch::channel(0_i64);
        let task = tokio::spawn(async move {
            let mut generation = 0;
            loop {
                let result = async {
                    let response = client.http
                        .get(format!("{}/api/v1/agent/commands", client.base))
                        .query(&[("after", generation)])
                        .bearer_auth(&token)
                        .timeout(Duration::from_secs(35))
                        .send().await.context("command wait")?
                        .error_for_status().context("command wait status")?;
                    let body: CommandResponse = response.json().await.context("command parse")?;
                    Ok::<_, anyhow::Error>(body)
                }.await;
                match result {
                    Ok(response) => if let Some(next) = response.refresh_generation {
                        if next > generation {
                            generation = next;
                            if tx.send(next).is_err() { break; }
                        }
                    },
                    Err(error) => {
                        tracing::warn!("command wait: {error:#}");
                        tokio::time::sleep(Duration::from_secs(10)).await;
                    }
                }
            }
        });
        (rx, task)
    }

    pub async fn ingest(&self, state: &State, report: &Report) -> Result<()> {
        let resp = self.http
            .post(format!("{}/api/v1/agent/ingest", self.base))
            .bearer_auth(&state.token)
            .json(report)
            .send().await
            .context("ingest send")?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            anyhow::bail!("ingest {}: {}", status, body);
        }

        Ok(())
    }
}

#[derive(serde::Deserialize)]
struct CommandResponse {
    refresh_generation: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[tokio::test]
    async fn command_response_wakes_refresh_without_waiting_for_heartbeat() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let length = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..length]);
            assert!(request.starts_with("GET /api/v1/agent/commands?after=0 "));
            let body = r#"{"refresh_generation":1}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        });
        let client = ReportClient { http: Client::new(), base: format!("http://{address}") };
        let state = State {
            agent_id: uuid::Uuid::new_v4(),
            token: "test-token".into(),
            enrolled_at: chrono::Utc::now(),
            last_report_at: None,
        };
        let (mut rx, task) = client.watch_refresh(&state);
        tokio::time::timeout(Duration::from_secs(2), rx.changed()).await.unwrap().unwrap();
        assert_eq!(*rx.borrow(), 1);
        task.abort();
        server.join().unwrap();
    }
}
