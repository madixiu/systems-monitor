use anyhow::{bail, Context, Result};
use pak_monitor_release::{is_newer, Manifest, VerifyingKey, MAX_RELEASE_BYTES};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use uuid::Uuid;

use crate::update::{replace_file, sync_directory, VerifiedRelease};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Component {
    Agent,
    Updater,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Prepared,
    Replacing,
    Restoring,
    Succeeded,
    RolledBack,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Journal {
    format: u32,
    pub job_id: Uuid,
    pub component: Component,
    pub phase: Phase,
    installed_version: String,
    installed_name: String,
    manifest: Manifest,
}

pub trait ServiceControl {
    fn stop(&mut self, component: Component) -> Result<()>;
    fn start(&mut self, component: Component) -> Result<()>;
    fn healthy(&mut self, component: Component, expected_version: &str) -> Result<bool>;
}

// The caller must exclusively own the protected directory and run outside the component being replaced.
pub struct Recovery<'a> {
    directory: &'a Path,
    agent: &'a Path,
    updater: &'a Path,
}

impl<'a> Recovery<'a> {
    pub fn new(directory: &'a Path, agent: &'a Path, updater: &'a Path) -> Self {
        Self { directory, agent, updater }
    }

    fn journal_path(&self) -> PathBuf { self.directory.join("update-journal.json") }
    fn candidate(&self, id: Uuid) -> PathBuf { self.directory.join(format!("{id}.candidate")) }
    fn backup(&self, id: Uuid) -> PathBuf { self.directory.join(format!("{id}.backup")) }
    fn restore(&self, id: Uuid) -> PathBuf { self.directory.join(format!("{id}.restore")) }
    fn installed(&self, component: Component) -> &Path {
        match component { Component::Agent => self.agent, Component::Updater => self.updater }
    }

    fn installed_name(&self, component: Component) -> Result<String> {
        let installed = self.installed(component);
        let parent = installed.parent().context("component has no parent directory")?;
        if parent.canonicalize().context("resolve component directory")? !=
            self.directory.canonicalize().context("resolve update directory")? {
            bail!("update files must be in the component directory");
        }
        Ok(installed.file_name().and_then(|name| name.to_str())
            .context("invalid component filename")?.to_owned())
    }

    pub fn load(&self) -> Result<Option<Journal>> {
        let file = match std::fs::File::open(self.journal_path()) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error).context("open update journal"),
        };
        if file.metadata()?.len() > 16 * 1024 { bail!("update journal is too large"); }
        let journal: Journal = serde_json::from_reader(file).context("parse update journal")?;
        if journal.format != 1 { bail!("unsupported update journal format"); }
        if self.installed_name(journal.component)? != journal.installed_name {
            bail!("component path does not match the update journal");
        }
        Ok(Some(journal))
    }

    fn save(&self, journal: &Journal) -> Result<()> {
        let temp = self.directory.join(format!(".journal-{}.tmp", Uuid::new_v4()));
        let result = (|| -> Result<()> {
            write_new(&temp, &serde_json::to_vec(journal)?)?;
            replace_file(&temp, &self.journal_path())?;
            sync_directory(&self.journal_path())
        })();
        if result.is_err() && temp.exists() {
            if let Err(cleanup) = std::fs::remove_file(&temp) {
                tracing::warn!(%cleanup, "could not remove temporary update journal");
            }
        }
        result
    }

    pub fn prepare(&self, job_id: Uuid, installed_version: &str, release: &VerifiedRelease) -> Result<Journal> {
        if self.load()?.is_some() { bail!("an update journal already exists"); }
        if !is_newer(installed_version, &release.manifest.version)? {
            bail!("update must be newer than the installed component");
        }
        let component = match release.manifest.component.as_str() {
            "agent" => Component::Agent,
            "updater" => Component::Updater,
            _ => bail!("unsupported update component"),
        };
        let installed_name = self.installed_name(component)?;
        let candidate = self.candidate(job_id);
        remove_if_present(&candidate).context("remove incomplete staged update")?;
        write_new(&candidate, &release.binary).context("stage update")?;
        sync_directory(&candidate)?;
        let journal = Journal {
            format: 1, job_id, component, phase: Phase::Prepared,
            installed_version: installed_version.to_owned(), installed_name, manifest: release.manifest.clone(),
        };
        self.save(&journal)?;
        Ok(journal)
    }

    pub fn install(
        &self, job_id: Uuid, root: &VerifyingKey, target: &str, service: &mut impl ServiceControl,
    ) -> Result<()> {
        let mut journal = self.load()?.context("update journal is missing")?;
        if journal.job_id != job_id { bail!("update job does not match the journal"); }
        if journal.phase != Phase::Prepared { bail!("update is not prepared"); }
        let result = (|| -> Result<()> {
            let candidate = self.candidate(journal.job_id);
            if std::fs::metadata(&candidate)?.len() > MAX_RELEASE_BYTES as u64 {
                bail!("staged update is too large");
            }
            let binary = std::fs::read(&candidate).context("read staged update")?;
            journal.manifest.verify(&binary, root).context("verify staged update")?;
            let component = match journal.component { Component::Agent => "agent", Component::Updater => "updater" };
            if journal.manifest.component != component || journal.manifest.target != target ||
                !is_newer(&journal.installed_version, &journal.manifest.version)? {
                bail!("staged update does not match the installed component");
            }
            service.stop(journal.component)?;
            copy_new(self.installed(journal.component), &self.backup(journal.job_id))?;
            sync_directory(&self.backup(journal.job_id))?;
            journal.phase = Phase::Replacing;
            self.save(&journal)?;
            replace_file(&self.candidate(journal.job_id), self.installed(journal.component))?;
            sync_directory(self.installed(journal.component))?;
            service.start(journal.component)?;
            if !service.healthy(journal.component, &journal.manifest.version)? {
                bail!("updated component failed its health check");
            }
            journal.phase = Phase::Succeeded;
            self.save(&journal)?;
            Ok(())
        })();
        if let Err(error) = result {
            return match self.recover(service) {
                Ok(()) => Err(error),
                Err(recovery) => Err(error.context(format!("rollback also failed: {recovery:#}"))),
            };
        }
        Ok(())
    }

    pub fn recover(&self, service: &mut impl ServiceControl) -> Result<()> {
        let Some(mut journal) = self.load()? else { return Ok(()); };
        match journal.phase {
            Phase::Prepared => {
                service.start(journal.component)?;
                if !service.healthy(journal.component, &journal.installed_version)? {
                    bail!("original component failed its health check");
                }
            }
            Phase::Replacing | Phase::Restoring => {
                service.stop(journal.component)?;
                journal.phase = Phase::Restoring;
                self.save(&journal)?;
                let restore = self.restore(journal.job_id);
                remove_if_present(&restore)?;
                copy_new(&self.backup(journal.job_id), &restore)?;
                replace_file(&restore, self.installed(journal.component))?;
                sync_directory(self.installed(journal.component))?;
                service.start(journal.component)?;
                if !service.healthy(journal.component, &journal.installed_version)? {
                    bail!("restored component failed its health check");
                }
            }
            Phase::Succeeded | Phase::RolledBack => return Ok(()),
        }
        journal.phase = Phase::RolledBack;
        self.save(&journal)
    }

    pub fn acknowledge(&self) -> Result<()> {
        let Some(journal) = self.load()? else { return Ok(()); };
        if !matches!(journal.phase, Phase::Succeeded | Phase::RolledBack) {
            bail!("cannot acknowledge an unfinished update");
        }
        for path in [self.candidate(journal.job_id), self.backup(journal.job_id), self.restore(journal.job_id)] {
            remove_if_present(&path).context("remove update artifact")?;
        }
        std::fs::remove_file(self.journal_path()).context("remove update journal")?;
        sync_directory(&self.journal_path())
    }

    pub fn discard_unprepared(&self, job_id: Uuid) -> Result<()> {
        if self.load()?.is_some() { bail!("cannot discard a journaled update"); }
        remove_if_present(&self.candidate(job_id))?;
        sync_directory(&self.journal_path())
    }

    pub fn artifacts(&self, job_id: Uuid) -> [PathBuf; 3] {
        [self.candidate(job_id), self.backup(job_id), self.restore(job_id)]
    }
}

fn remove_if_present(path: &Path) -> Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(bytes)?;
    file.sync_all().context("flush update file")
}

fn copy_new(from: &Path, to: &Path) -> Result<()> {
    let mut source = std::fs::File::open(from).context("open existing component")?;
    let mut target = std::fs::OpenOptions::new().write(true).create_new(true).open(to)?;
    std::io::copy(&mut source, &mut target)?;
    target.sync_all().context("flush update backup")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::update::SigningGeneration;
    use pak_monitor_release::{Delegation, SigningKey};

    struct MockService {
        binary: PathBuf,
        fail_new: bool,
        fail_start_once: bool,
    }

    impl ServiceControl for MockService {
        fn stop(&mut self, _: Component) -> Result<()> { Ok(()) }
        fn start(&mut self, _: Component) -> Result<()> {
            if self.fail_start_once {
                self.fail_start_once = false;
                bail!("simulated startup failure");
            }
            Ok(())
        }
        fn healthy(&mut self, _: Component, version: &str) -> Result<bool> {
            let binary = std::fs::read(&self.binary)?;
            Ok(if version == "0.2.0" { binary == b"original" } else { !self.fail_new && binary != b"original" })
        }
    }

    fn release() -> (VerifiedRelease, VerifyingKey) {
        let root = SigningKey::from_bytes(&[1; 32]);
        let key = SigningKey::from_bytes(&[2; 32]);
        let delegation = Delegation::sign(&key.verifying_key(), 1, &root).unwrap();
        let mut binary = vec![0; 128];
        binary[..2].copy_from_slice(b"MZ");
        binary[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        binary[64..68].copy_from_slice(b"PE\0\0");
        binary[68..70].copy_from_slice(&0x8664u16.to_le_bytes());
        let manifest = Manifest::sign("0.3.0".into(), "windows-x64".into(), "agent".into(), &binary, delegation, &key).unwrap();
        let signing_generation = SigningGeneration { generation: 1, public_key: manifest.delegation.public_key.clone() };
        (VerifiedRelease { manifest, binary, signing_generation }, root.verifying_key())
    }

    fn fixture() -> (PathBuf, PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("pak-recovery-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let agent = dir.join("agent.exe");
        let updater = dir.join("updater.exe");
        std::fs::write(&agent, b"original").unwrap();
        std::fs::write(&updater, b"updater").unwrap();
        (dir, agent, updater)
    }

    fn cleanup(dir: PathBuf, agent: PathBuf, updater: PathBuf) {
        std::fs::remove_file(agent).unwrap();
        std::fs::remove_file(updater).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn installs_only_after_signature_verification_and_keeps_journal_until_acknowledged() {
        let (dir, agent, updater) = fixture();
        let recovery = Recovery::new(&dir, &agent, &updater);
        let (release, root) = release();
        let journal = recovery.prepare(Uuid::new_v4(), "0.2.0", &release).unwrap();
        let mut service = MockService { binary: agent.clone(), fail_new: false, fail_start_once: false };
        assert!(recovery.acknowledge().is_err());
        recovery.install(journal.job_id, &root, "windows-x64", &mut service).unwrap();
        assert_eq!(std::fs::read(&agent).unwrap(), release.binary);
        assert_eq!(recovery.load().unwrap().unwrap().phase, Phase::Succeeded);
        recovery.recover(&mut service).unwrap();
        recovery.acknowledge().unwrap();
        cleanup(dir, agent, updater);
    }

    #[test]
    fn failed_health_or_modified_candidate_rolls_back() {
        for tamper in [false, true] {
            let (dir, agent, updater) = fixture();
            let recovery = Recovery::new(&dir, &agent, &updater);
            let (release, root) = release();
            let journal = recovery.prepare(Uuid::new_v4(), "0.2.0", &release).unwrap();
            if tamper { std::fs::write(recovery.candidate(journal.job_id), b"tampered").unwrap(); }
            let mut service = MockService { binary: agent.clone(), fail_new: !tamper, fail_start_once: false };
            assert!(recovery.install(journal.job_id, &root, "windows-x64", &mut service).is_err());
            assert_eq!(std::fs::read(&agent).unwrap(), b"original");
            assert_eq!(recovery.load().unwrap().unwrap().phase, Phase::RolledBack);
            recovery.acknowledge().unwrap();
            cleanup(dir, agent, updater);
        }
    }

    #[test]
    fn resumes_rollback_after_interruption_before_or_after_replacement() {
        for (replaced, missing) in [(false, false), (true, false), (false, true)] {
            let (dir, agent, updater) = fixture();
            let recovery = Recovery::new(&dir, &agent, &updater);
            let (release, _) = release();
            let mut journal = recovery.prepare(Uuid::new_v4(), "0.2.0", &release).unwrap();
            copy_new(&agent, &recovery.backup(journal.job_id)).unwrap();
            journal.phase = Phase::Replacing;
            recovery.save(&journal).unwrap();
            if replaced { replace_file(&recovery.candidate(journal.job_id), &agent).unwrap(); }
            if missing { std::fs::remove_file(&agent).unwrap(); }
            let mut service = MockService { binary: agent.clone(), fail_new: false, fail_start_once: true };
            assert!(recovery.recover(&mut service).is_err());
            assert_eq!(recovery.load().unwrap().unwrap().phase, Phase::Restoring);
            recovery.recover(&mut service).unwrap();
            assert_eq!(std::fs::read(&agent).unwrap(), b"original");
            assert_eq!(recovery.load().unwrap().unwrap().phase, Phase::RolledBack);
            recovery.acknowledge().unwrap();
            cleanup(dir, agent, updater);
        }
    }

    #[test]
    fn retries_partial_staging_but_never_overwrites_an_active_or_invalid_journal() {
        let (dir, agent, updater) = fixture();
        let recovery = Recovery::new(&dir, &agent, &updater);
        let (release, _) = release();
        let job = Uuid::new_v4();
        std::fs::write(recovery.candidate(job), b"partial").unwrap();
        recovery.prepare(job, "0.2.0", &release).unwrap();
        assert_eq!(std::fs::read(recovery.candidate(job)).unwrap(), release.binary);
        assert!(recovery.prepare(Uuid::new_v4(), "0.2.0", &release).is_err());
        std::fs::write(recovery.journal_path(), b"broken").unwrap();
        assert!(recovery.load().is_err());
        let mut service = MockService { binary: agent.clone(), fail_new: false, fail_start_once: false };
        assert!(recovery.recover(&mut service).is_err());
        assert_eq!(std::fs::read(&agent).unwrap(), b"original");
        std::fs::remove_file(recovery.candidate(job)).unwrap();
        std::fs::remove_file(recovery.journal_path()).unwrap();
        cleanup(dir, agent, updater);
    }
}
