use anyhow::{bail, Context, Result};
use pak_monitor_release::VerifyingKey;
use std::path::Path;

use crate::update::{SigningStore, UpdateClient};
use crate::update_recovery::{Component, Phase, Recovery, ServiceControl};

pub trait AgentControl: ServiceControl {
    fn running_version(&self) -> Result<Option<String>>;
}

pub struct Coordinator<'a> {
    pub recovery: Recovery<'a>,
    pub client: &'a UpdateClient,
    pub store: SigningStore<'a>,
    pub root: &'a VerifyingKey,
    pub token: &'a str,
    pub target: &'a str,
    pub journal_path: &'a Path,
}

impl Coordinator<'_> {
    pub async fn poll(
        &self,
        service: &mut impl AgentControl,
        require_if_exists: impl Fn(&Path) -> Result<()>,
    ) -> Result<()> {
        require_if_exists(self.journal_path)?;
        if let Some(journal) = self.recovery.load()? {
            if journal.component != Component::Agent { bail!("updater self-updates are disabled"); }
            for path in self.recovery.artifacts(journal.job_id) { require_if_exists(&path)?; }
            if !matches!(journal.phase, Phase::Succeeded | Phase::RolledBack) {
                self.recovery.recover(service)?;
            }
            let result = self.recovery.load()?.context("update journal disappeared")?;
            let (status, detail) = match result.phase {
                Phase::Succeeded => ("succeeded", None),
                Phase::RolledBack => ("rolled_back", Some("Update was rolled back after failure or interruption")),
                _ => bail!("update recovery has not completed"),
            };
            self.client.set_status(self.token, result.job_id, status, detail).await?;
            self.recovery.acknowledge()?;
            return Ok(());
        }
        let pending = self.client.pending(self.token).await?;
        let Some(job) = pending.job_id else { return Ok(()); };
        let status = pending.status.as_deref().context("pending job has no status")?;
        if status == "installing" {
            for path in self.recovery.artifacts(job) { require_if_exists(&path)?; }
            self.client.set_status(self.token, job, "failed", Some("Update interrupted before staging")).await?;
            self.recovery.discard_unprepared(job)?;
            return Ok(());
        }
        if !["queued", "downloading"].contains(&status) { bail!("unexpected pending update status"); }
        if pending.component.as_deref() != Some("agent") || pending.target.as_deref() != Some(self.target) {
            self.client.set_status(self.token, job, "failed", Some("Update target or component is unsupported")).await?;
            return Ok(());
        }
        let version = service.running_version()?.context("agent has not completed a heartbeat")?;
        self.client.set_status(self.token, job, "downloading", None).await?;
        let release = match self.client.download(self.token, job, self.root, self.target, "agent", &version, &self.store).await {
            Ok(release) => release,
            Err(error) if error.chain().any(|cause| cause.downcast_ref::<reqwest::Error>().is_some()) => return Err(error),
            Err(error) => {
                tracing::error!("rejecting update {job}: {error:#}");
                self.client.set_status(self.token, job, "failed", Some("Update failed verification")).await?;
                return Ok(());
            }
        };
        if pending.version.as_deref() != Some(release.manifest.version.as_str()) ||
            service.running_version()?.as_deref() != Some(version.as_str()) {
            self.client.set_status(self.token, job, "failed", Some("Agent or release changed during download")).await?;
            return Ok(());
        }
        self.client.set_status(self.token, job, "installing", None).await?;
        self.recovery.prepare(job, &version, &release)?;
        self.recovery.install(job, self.root, self.target, service)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use pak_monitor_release::{Delegation, Manifest, SigningKey};
    use serde_json::{json, Value};
    use std::io::{Read, Write};
    use std::path::PathBuf;
    use uuid::Uuid;

    struct MockAgent {
        path: PathBuf,
        fail_new: bool,
    }

    impl ServiceControl for MockAgent {
        fn stop(&mut self, _: Component) -> Result<()> { Ok(()) }
        fn start(&mut self, _: Component) -> Result<()> { Ok(()) }
        fn healthy(&mut self, _: Component, version: &str) -> Result<bool> {
            let binary = std::fs::read(&self.path)?;
            Ok(if version == "0.2.0" { binary == b"original" } else { !self.fail_new && binary != b"original" })
        }
    }

    impl AgentControl for MockAgent {
        fn running_version(&self) -> Result<Option<String>> {
            Ok(Some(if std::fs::read(&self.path)? == b"original" { "0.2.0" } else { "0.4.0" }.into()))
        }
    }

    struct Expected {
        method: &'static str,
        path: String,
        status: Option<&'static str>,
        response: Value,
    }

    fn serve(requests: Vec<Expected>) -> (String, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let thread = std::thread::spawn(move || {
            for expected in requests {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
                let mut bytes = Vec::new();
                loop {
                    let mut byte = [0];
                    stream.read_exact(&mut byte).unwrap();
                    bytes.push(byte[0]);
                    if bytes.ends_with(b"\r\n\r\n") { break; }
                    assert!(bytes.len() < 8192);
                }
                let header = String::from_utf8(bytes).unwrap();
                assert!(header.starts_with(&format!("{} {} ", expected.method, expected.path)));
                assert!(header.to_ascii_lowercase().contains("\r\nauthorization: bearer test-token\r\n"));
                let length = header.lines().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
                }).unwrap_or(0);
                let mut body = vec![0; length];
                stream.read_exact(&mut body).unwrap();
                if let Some(status) = expected.status {
                    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["status"], status);
                }
                let response = expected.response.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response.len(), response).unwrap();
            }
        });
        (format!("http://{address}"), thread)
    }

    #[tokio::test]
    async fn queued_job_installs_or_reports_rollback() {
        for fail_new in [false, true] {
            let dir = std::env::temp_dir().join(format!("pak-coordinator-test-{}", Uuid::new_v4()));
            std::fs::create_dir(&dir).unwrap();
            let agent = dir.join("agent.exe");
            let updater = dir.join("updater.exe");
            let pin = dir.join("pin.json");
            let journal_path = dir.join("update-journal.json");
            std::fs::write(&agent, b"original").unwrap();
            std::fs::write(&updater, b"updater").unwrap();
            SigningStore::new(&pin).initialize().unwrap();
            let root = SigningKey::from_bytes(&[1; 32]);
            let key = SigningKey::from_bytes(&[2; 32]);
            let delegation = Delegation::sign(&key.verifying_key(), 1, &root).unwrap();
            let mut binary = vec![0; 128];
            binary[..2].copy_from_slice(b"MZ");
            binary[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
            binary[64..68].copy_from_slice(b"PE\0\0");
            binary[68..70].copy_from_slice(&0x8664u16.to_le_bytes());
            let manifest = Manifest::sign("0.4.0".into(), "windows-x64".into(), "agent".into(), &binary, delegation, &key).unwrap();
            let job = Uuid::new_v4();
            let path = format!("/api/v1/agent/updates/{job}");
            let result_status = if fail_new { "rolled_back" } else { "succeeded" };
            let (base, thread) = serve(vec![
                Expected { method: "GET", path: "/api/v1/agent/updates/pending".into(), status: None,
                    response: json!({"job_id": job, "status": "queued", "component": "agent", "target": "windows-x64", "version": "0.4.0"}) },
                Expected { method: "POST", path: format!("{path}/status"), status: Some("downloading"), response: json!({"ok": true}) },
                Expected { method: "GET", path: path.clone(), status: None,
                    response: json!({"manifest": manifest, "binary_base64": base64::engine::general_purpose::STANDARD.encode(&binary)}) },
                Expected { method: "POST", path: format!("{path}/status"), status: Some("installing"), response: json!({"ok": true}) },
                Expected { method: "POST", path: format!("{path}/status"), status: Some(result_status), response: json!({"ok": true}) },
            ]);
            let client = UpdateClient::for_test(base);
            let verifying_key = root.verifying_key();
            let coordinator = Coordinator {
                recovery: Recovery::new(&dir, &agent, &updater), client: &client,
                store: SigningStore::new(&pin), root: &verifying_key, token: "test-token",
                target: "windows-x64", journal_path: &journal_path,
            };
            let mut service = MockAgent { path: agent.clone(), fail_new };
            let first = coordinator.poll(&mut service, |_| Ok(())).await;
            assert_eq!(first.is_err(), fail_new);
            coordinator.poll(&mut service, |_| Ok(())).await.unwrap();
            assert_eq!(std::fs::read(&agent).unwrap(), if fail_new { b"original".to_vec() } else { binary });
            assert!(!journal_path.exists());
            thread.join().unwrap();
            for path in [agent, updater, pin] { std::fs::remove_file(path).unwrap(); }
            std::fs::remove_dir(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn interrupted_before_journaling_is_failed_without_touching_agent() {
        let dir = std::env::temp_dir().join(format!("pak-coordinator-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let agent = dir.join("agent.exe");
        let updater = dir.join("updater.exe");
        let pin = dir.join("pin.json");
        let journal_path = dir.join("update-journal.json");
        std::fs::write(&agent, b"original").unwrap();
        std::fs::write(&updater, b"updater").unwrap();
        SigningStore::new(&pin).initialize().unwrap();
        let job = Uuid::new_v4();
        let candidate = dir.join(format!("{job}.candidate"));
        std::fs::write(&candidate, b"partial").unwrap();
        let path = format!("/api/v1/agent/updates/{job}/status");
        let (base, thread) = serve(vec![
            Expected { method: "GET", path: "/api/v1/agent/updates/pending".into(), status: None,
                response: json!({"job_id": job, "status": "installing", "component": "agent", "target": "windows-x64", "version": "0.4.0"}) },
            Expected { method: "POST", path, status: Some("failed"), response: json!({"ok": true}) },
        ]);
        let client = UpdateClient::for_test(base);
        let root = SigningKey::from_bytes(&[1; 32]).verifying_key();
        let coordinator = Coordinator {
            recovery: Recovery::new(&dir, &agent, &updater), client: &client,
            store: SigningStore::new(&pin), root: &root, token: "test-token",
            target: "windows-x64", journal_path: &journal_path,
        };
        let mut service = MockAgent { path: agent.clone(), fail_new: false };
        coordinator.poll(&mut service, |_| Ok(())).await.unwrap();
        assert_eq!(std::fs::read(&agent).unwrap(), b"original");
        assert!(!candidate.exists());
        thread.join().unwrap();
        for path in [agent, updater, pin] { std::fs::remove_file(path).unwrap(); }
        std::fs::remove_dir(dir).unwrap();
    }
}
