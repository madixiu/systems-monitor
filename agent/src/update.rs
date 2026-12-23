use anyhow::{bail, Context, Result};
use base64::Engine;
use pak_monitor_release::{is_newer, Manifest, VerifyingKey, MAX_RELEASE_BYTES};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use std::time::Duration;
use uuid::Uuid;

const MAX_MANIFEST_BYTES: usize = 16 * 1024;
const MAX_DOWNLOAD_BYTES: usize = MAX_RELEASE_BYTES.div_ceil(3) * 4 + MAX_MANIFEST_BYTES;

#[derive(Debug, Deserialize)]
pub struct PendingUpdate {
    pub job_id: Option<Uuid>,
    pub status: Option<String>,
    pub component: Option<String>,
    pub version: Option<String>,
    pub target: Option<String>,
}

#[derive(Deserialize)]
struct Download {
    manifest: Manifest,
    binary_base64: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SigningGeneration {
    pub generation: u64,
    pub public_key: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SigningState {
    format: u32,
    pinned: Option<SigningGeneration>,
}

// The updater must hold an exclusive process lock and protect the parent directory with an ACL.
pub struct SigningStore<'a> {
    path: &'a Path,
}

impl<'a> SigningStore<'a> {
    pub fn new(path: &'a Path) -> Self {
        Self { path }
    }

    pub fn initialize(&self) -> Result<()> {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true)
            .open(self.path).context("create signing state")?;
        file.write_all(&serde_json::to_vec(&SigningState { format: 1, pinned: None })?)?;
        file.sync_all().context("flush signing state")?;
        sync_directory(self.path)?;
        Ok(())
    }

    pub fn load(&self) -> Result<Option<SigningGeneration>> {
        let file = std::fs::File::open(self.path).context("open signing state")?;
        if file.metadata()?.len() > 1024 {
            bail!("signing state is too large");
        }
        let state: SigningState = serde_json::from_reader(file).context("parse signing state")?;
        if state.format != 1 {
            bail!("unsupported signing state format");
        }
        if let Some(ref pinned) = state.pinned {
            if pinned.generation == 0 || pinned.public_key.len() != 64 ||
                !pinned.public_key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                bail!("invalid signing state");
            }
            pak_monitor_release::public_key(&pinned.public_key).context("invalid signing state key")?;
        }
        Ok(state.pinned)
    }

    fn advance(&self, release: &VerifiedRelease) -> Result<()> {
        let previous = self.load()?;
        validate_generation(previous.as_ref(), &release.signing_generation)?;
        if previous.as_ref() == Some(&release.signing_generation) {
            return Ok(());
        }
        let parent = self.path.parent().filter(|path| !path.as_os_str().is_empty())
            .context("signing state requires a parent directory")?;
        let temp = parent.join(format!(".signing-state-{}.tmp", Uuid::new_v4()));
        let result = (|| -> Result<()> {
            let mut file = std::fs::OpenOptions::new().write(true).create_new(true)
                .open(&temp).context("create temporary signing state")?;
            file.write_all(&serde_json::to_vec(&SigningState {
                format: 1, pinned: Some(release.signing_generation.clone()),
            })?)?;
            file.sync_all().context("flush temporary signing state")?;
            drop(file);
            replace_file(&temp, self.path)?;
            sync_directory(self.path)?;
            Ok(())
        })();
        if result.is_err() && temp.exists() {
            if let Err(error) = std::fs::remove_file(&temp) {
                tracing::warn!(%error, "could not remove temporary signing state");
            }
        }
        result
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn replace_file(from: &Path, to: &Path) -> Result<()> {
    std::fs::rename(from, to).context("replace signing state")
}

#[cfg(target_os = "windows")]
pub(crate) fn replace_file(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH};
    let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    unsafe {
        MoveFileExW(PCWSTR(from.as_ptr()), PCWSTR(to.as_ptr()), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)
            .context("replace signing state")?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(crate) fn sync_directory(path: &Path) -> Result<()> {
    let parent = path.parent().filter(|path| !path.as_os_str().is_empty())
        .context("signing state requires a parent directory")?;
    std::fs::File::open(parent)?.sync_all().context("flush signing state directory")
}

#[cfg(target_os = "windows")]
pub(crate) fn sync_directory(_path: &Path) -> Result<()> {
    Ok(())
}

pub struct VerifiedRelease {
    pub manifest: Manifest,
    pub binary: Vec<u8>,
    pub signing_generation: SigningGeneration,
}

pub struct UpdateClient {
    http: Client,
    base: String,
}

impl UpdateClient {
    pub fn new(base: &str) -> Result<Self> {
        let url = Url::parse(base).context("invalid update server URL")?;
        if url.scheme() != "https" || url.host().is_none() || !url.username().is_empty()
            || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
        {
            bail!("update server URL must be HTTPS without credentials, query, or fragment");
        }

        let http = Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(120))
            .build()?;
        Ok(Self { http, base: base.trim_end_matches('/').to_owned() })
    }

    #[cfg(test)]
    pub(crate) fn for_test(base: String) -> Self {
        Self { http: Client::new(), base }
    }

    pub async fn pending(&self, token: &str) -> Result<PendingUpdate> {
        let response = self.http.get(format!("{}/api/v1/agent/updates/pending", self.base))
            .bearer_auth(token).send().await.context("request pending update")?
            .error_for_status().context("pending update status")?;
        let bytes = read_bounded(response, MAX_MANIFEST_BYTES).await?;
        serde_json::from_slice(&bytes).context("parse pending update")
    }

    pub async fn set_status(&self, token: &str, job: Uuid, status: &str, detail: Option<&str>) -> Result<()> {
        self.http.post(format!("{}/api/v1/agent/updates/{job}/status", self.base))
            .bearer_auth(token).json(&serde_json::json!({ "status": status, "detail": detail }))
            .send().await.context("send update status")?
            .error_for_status().context("update status rejected")?;
        Ok(())
    }

    pub async fn download(
        &self,
        token: &str,
        job: Uuid,
        root: &VerifyingKey,
        target: &str,
        component: &str,
        installed_version: &str,
        signing_store: &SigningStore<'_>,
    ) -> Result<VerifiedRelease> {
        let previous = signing_store.load()?;
        let response = self.http.get(format!("{}/api/v1/agent/updates/{job}", self.base))
            .bearer_auth(token).send().await.context("download update")?
            .error_for_status().context("download update status")?;
        let bytes = read_bounded(response, MAX_DOWNLOAD_BYTES).await?;
        let download: Download = serde_json::from_slice(&bytes).context("parse update download")?;
        if download.binary_base64.len() > MAX_RELEASE_BYTES.div_ceil(3) * 4 {
            bail!("encoded update exceeds size limit");
        }
        let binary = base64::engine::general_purpose::STANDARD
            .decode(download.binary_base64).context("invalid update encoding")?;
        let release = verify_release(download.manifest, binary, root, target, component, installed_version, previous.as_ref())?;
        signing_store.advance(&release)?;
        Ok(release)
    }
}

async fn read_bounded(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>> {
    if response.content_length().is_some_and(|length| length > limit as u64) {
        bail!("update response exceeds size limit");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.context("read update response")? {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            bail!("update response exceeds size limit");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn verify_release(
    manifest: Manifest,
    binary: Vec<u8>,
    root: &VerifyingKey,
    target: &str,
    component: &str,
    installed_version: &str,
    previous: Option<&SigningGeneration>,
) -> Result<VerifiedRelease> {
    manifest.verify(&binary, root).context("verify update")?;
    if manifest.target != target || manifest.component != component {
        bail!("update target or component does not match");
    }
    if !is_newer(installed_version, &manifest.version)? {
        bail!("update must be newer than the installed component");
    }
    let next = SigningGeneration {
        generation: manifest.delegation.generation,
        public_key: manifest.delegation.public_key.clone(),
    };
    validate_generation(previous, &next)?;
    Ok(VerifiedRelease { manifest, binary, signing_generation: next })
}

fn validate_generation(previous: Option<&SigningGeneration>, next: &SigningGeneration) -> Result<()> {
    if let Some(previous) = previous {
        if next.generation < previous.generation ||
            (next.generation == previous.generation && next.public_key != previous.public_key)
        {
            bail!("update signing key generation is stale or conflicting");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use pak_monitor_release::{Delegation, SigningKey};
    use std::io::{Read, Write};

    fn release(generation: u64, seed: u8) -> (Manifest, Vec<u8>, VerifyingKey) {
        let root = SigningKey::from_bytes(&[1; 32]);
        let key = SigningKey::from_bytes(&[seed; 32]);
        let delegation = Delegation::sign(&key.verifying_key(), generation, &root).unwrap();
        let mut binary = vec![0; 128];
        binary[..2].copy_from_slice(b"MZ");
        binary[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        binary[64..68].copy_from_slice(b"PE\0\0");
        binary[68..70].copy_from_slice(&0x8664u16.to_le_bytes());
        let manifest = Manifest::sign(
            "0.3.0".into(), "windows-x64".into(), "agent".into(), &binary, delegation, &key,
        ).unwrap();
        (manifest, binary, root.verifying_key())
    }

    #[test]
    fn requires_a_safe_https_server() {
        assert!(UpdateClient::new("https://systems-monitor.pak").is_ok());
        for url in [
            "http://systems-monitor.pak",
            "https://user@systems-monitor.pak",
            "https://systems-monitor.pak?override=1",
            "https://systems-monitor.pak/#fragment",
        ] {
            assert!(UpdateClient::new(url).is_err(), "{url}");
        }
    }

    #[test]
    fn rejects_tampering_wrong_component_and_downgrades() {
        let (manifest, binary, root) = release(1, 2);
        assert!(verify_release(manifest.clone(), binary.clone(), &root, "windows-x64", "agent", "0.2.0", None).is_ok());
        assert!(verify_release(manifest.clone(), binary.clone(), &root, "windows-x86", "agent", "0.2.0", None).is_err());
        assert!(verify_release(manifest.clone(), binary.clone(), &root, "windows-x64", "updater", "0.2.0", None).is_err());
        assert!(verify_release(manifest.clone(), binary.clone(), &root, "windows-x64", "agent", "0.3.0", None).is_err());
        let mut tampered = binary;
        tampered[100] = 1;
        assert!(verify_release(manifest, tampered, &root, "windows-x64", "agent", "0.2.0", None).is_err());
    }

    #[test]
    fn rejects_stale_and_conflicting_signing_generations() {
        let (first, binary, root) = release(1, 2);
        let pinned = SigningGeneration { generation: 1, public_key: first.delegation.public_key.clone() };
        assert!(verify_release(first.clone(), binary.clone(), &root, "windows-x64", "agent", "0.2.0", Some(&pinned)).is_ok());
        let (second, _, _) = release(2, 3);
        let next = verify_release(second, binary.clone(), &root, "windows-x64", "agent", "0.2.0", Some(&pinned)).unwrap();
        assert!(verify_release(first, binary.clone(), &root, "windows-x64", "agent", "0.2.0", Some(&next.signing_generation)).is_err());
        let (conflict, _, _) = release(1, 3);
        assert!(verify_release(conflict, binary, &root, "windows-x64", "agent", "0.2.0", Some(&pinned)).is_err());
    }

    #[test]
    fn signing_state_survives_reload_and_fails_closed() {
        let dir = std::env::temp_dir().join(format!("pak-signing-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("signing.json");
        let store = SigningStore::new(&path);
        assert!(store.load().is_err());
        store.initialize().unwrap();
        assert!(store.initialize().is_err());
        assert_eq!(store.load().unwrap(), None);
        let (first, binary, root) = release(1, 2);
        let first = verify_release(first, binary.clone(), &root, "windows-x64", "agent", "0.2.0", None).unwrap();
        store.advance(&first).unwrap();
        assert_eq!(SigningStore::new(&path).load().unwrap(), Some(first.signing_generation.clone()));
        let (next, _, _) = release(2, 3);
        let next = verify_release(next, binary.clone(), &root, "windows-x64", "agent", "0.2.0", Some(&first.signing_generation)).unwrap();
        store.advance(&next).unwrap();
        assert!(store.advance(&first).is_err());
        assert_eq!(store.load().unwrap(), Some(next.signing_generation));
        std::fs::write(&path, b"not-json").unwrap();
        assert!(store.load().is_err());
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[tokio::test]
    async fn bounds_responses_even_without_a_content_length() {
        for response in [
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n12345",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n12345\r\n0\r\n\r\n",
        ] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let thread = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 1024];
                stream.read(&mut request).unwrap();
                stream.write_all(response.as_bytes()).unwrap();
            });
            let response = Client::new().get(format!("http://{address}")).send().await.unwrap();
            assert!(read_bounded(response, 4).await.is_err());
            thread.join().unwrap();
        }
    }

    #[tokio::test]
    async fn downloads_and_verifies_a_pending_release() {
        let (manifest, binary, root) = release(1, 2);
        let body = serde_json::json!({
            "manifest": manifest,
            "binary_base64": base64::engine::general_purpose::STANDARD.encode(&binary),
        }).to_string();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let job = Uuid::new_v4();
        let thread = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let len = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..len]).to_ascii_lowercase();
            assert!(request.starts_with(&format!("get /api/v1/agent/updates/{job} ")));
            assert!(request.contains("\r\nauthorization: bearer test-token\r\n"));
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        });
        // HTTP is injected only in this test; the production constructor requires HTTPS.
        let client = UpdateClient { http: Client::new(), base: format!("http://{address}") };
        let dir = std::env::temp_dir().join(format!("pak-signing-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("signing.json");
        let store = SigningStore::new(&path);
        store.initialize().unwrap();
        let result = client.download("test-token", job, &root, "windows-x64", "agent", "0.2.0", &store).await.unwrap();
        assert_eq!(result.binary, binary);
        assert_eq!(result.manifest.version, "0.3.0");
        assert_eq!(result.signing_generation.generation, 1);
        assert_eq!(store.load().unwrap(), Some(result.signing_generation));
        thread.join().unwrap();
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
