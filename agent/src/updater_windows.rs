use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use windows_service::{
    define_windows_service,
    service::{ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType},
    service_control_handler::{self, ServiceControlHandlerResult},
    service_dispatcher,
};

use crate::update::{SigningStore, UpdateClient};
use crate::update_coordinator::Coordinator;
use crate::update_recovery::Recovery;
use crate::windows_control::WindowsAgent;

const SERVICE_NAME: &str = "PakMonitorUpdater";
const DIRECTORY: &str = crate::config::CONFIG_DIR;
define_windows_service!(ffi_service_main, service_main);

#[derive(Deserialize)]
struct AgentIdentity {
    token: String,
}

pub fn run() -> Result<()> {
    let dir = Path::new(DIRECTORY);
    if std::env::args().any(|argument| argument == "--init-signing-state") {
        crate::windows_acl::require_protected(dir)?;
        crate::windows_acl::require_protected(&dir.join("release-root.pub"))?;
        read_root(dir)?;
        let path = dir.join("signing-state.json");
        SigningStore::new(&path).initialize()?;
        crate::windows_acl::require_protected(&path)?;
        println!("Signing state initialized.");
        return Ok(());
    }
    service_dispatcher::start(SERVICE_NAME, ffi_service_main)
        .context("start updater service dispatcher")
}

fn service_main(_: Vec<OsString>) {
    if let Err(error) = run_service() {
        if let Err(log_error) = report_startup_error(&format!("PakMonitorUpdater: {error:#}")) {
            eprintln!("could not write Windows event log: {log_error:#}");
        }
        eprintln!("updater service: {error:#}");
    }
}

fn report_startup_error(message: &str) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Security::PSID;
    use windows::Win32::System::EventLog::{DeregisterEventSource, RegisterEventSourceW, ReportEventW, EVENTLOG_ERROR_TYPE};
    let message: Vec<u16> = std::ffi::OsStr::new(message).encode_wide().chain(Some(0)).collect();
    unsafe {
        let source = RegisterEventSourceW(PCWSTR::null(), w!("Application"))?;
        let result = ReportEventW(source, EVENTLOG_ERROR_TYPE, 0, 0, PSID::default(), 0, Some(&[PCWSTR(message.as_ptr())]), None);
        let close = DeregisterEventSource(source);
        result?;
        close?;
    }
    Ok(())
}

fn service_status(state: ServiceState, exit: ServiceExitCode) -> ServiceStatus {
    ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: state,
        controls_accepted: if state == ServiceState::Running {
            ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN
        } else { ServiceControlAccept::empty() },
        exit_code: exit,
        checkpoint: if matches!(state, ServiceState::StartPending | ServiceState::StopPending) { 1 } else { 0 },
        wait_hint: match state {
            ServiceState::StartPending => Duration::from_secs(30),
            ServiceState::StopPending => Duration::from_secs(300),
            _ => Duration::ZERO,
        },
        process_id: None,
    }
}

fn run_service() -> Result<()> {
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let shared_status = Arc::new(Mutex::new(None::<service_control_handler::ServiceStatusHandle>));
    let handler_status = Arc::clone(&shared_status);
    let handler = move |control| match control {
        ServiceControl::Stop | ServiceControl::Shutdown => {
            if let Ok(status) = handler_status.lock() {
                if let Some(status) = *status {
                    if let Err(error) = status.set_service_status(service_status(ServiceState::StopPending, ServiceExitCode::Win32(0))) {
                        tracing::error!("report updater shutdown: {error}");
                    }
                }
            }
            let _ = shutdown_tx.send(true);
            ServiceControlHandlerResult::NoError
        }
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        _ => ServiceControlHandlerResult::NotImplemented,
    };
    let status = service_control_handler::register(SERVICE_NAME, handler)?;
    *shared_status.lock().map_err(|_| anyhow::anyhow!("updater status lock poisoned"))? = Some(status);
    status.set_service_status(service_status(ServiceState::StartPending, ServiceExitCode::Win32(0)))?;
    let result = (|| -> Result<()> {
        init_logging(Path::new(DIRECTORY))?;
        let worker = Worker::new(Path::new(DIRECTORY))?;
        let runtime = tokio::runtime::Runtime::new()?;
        if *shutdown_rx.borrow() { return Ok(()); }
        status.set_service_status(service_status(ServiceState::Running, ServiceExitCode::Win32(0)))?;
        runtime.block_on(worker.run(shutdown_rx))
    })();
    if let Err(error) = &result {
        tracing::error!("updater service stopped: {error:#}");
    }
    status.set_service_status(service_status(
        ServiceState::Stopped,
        if result.is_ok() { ServiceExitCode::Win32(0) } else { ServiceExitCode::ServiceSpecific(1) },
    ))?;
    result
}

fn init_logging(dir: &Path) -> Result<()> {
    crate::windows_acl::require_protected(dir)?;
    let path = dir.join("updater.log");
    require_if_exists(&path)?;
    let file = OpenOptions::new().create(true).append(true).open(&path)?;
    crate::windows_acl::require_protected(&path)?;
    tracing_subscriber::fmt().with_ansi(false).with_writer(Mutex::new(file)).try_init()
        .map_err(|error| anyhow::anyhow!("initialize logging: {error}"))
}

fn read_root(dir: &Path) -> Result<pak_monitor_release::VerifyingKey> {
    let path = dir.join("release-root.pub");
    crate::windows_acl::require_protected(&path)?;
    if std::fs::metadata(&path)?.len() > 256 { bail!("release root is too large"); }
    pak_monitor_release::public_key(&std::fs::read_to_string(path)?)
}

struct Worker {
    dir: PathBuf,
    agent: PathBuf,
    updater: PathBuf,
    root: pak_monitor_release::VerifyingKey,
    server_url: String,
    client: UpdateClient,
    _lock: File,
}

impl Worker {
    fn new(dir: &Path) -> Result<Self> {
        crate::windows_acl::require_protected(dir)?;
        let agent = dir.join("pak-monitor-agent.exe");
        let updater = dir.join("pak-monitor-updater.exe");
        for path in [&updater, &dir.join("agent.toml"), &dir.join("signing-state.json")] {
            crate::windows_acl::require_protected(path)?;
        }
        require_agent_or_recovery(dir, &agent, &updater)?;
        if std::env::current_exe()?.canonicalize()? != updater.canonicalize()? {
            bail!("updater executable is outside the protected installation path");
        }
        crate::windows_control::require_configs(&agent, &updater)?;
        let root = read_root(dir)?;
        let pin_path = dir.join("signing-state.json");
        SigningStore::new(&pin_path).load()?;
        let config = crate::config::Config::load()?;
        let client = UpdateClient::new(&config.server.url)?;
        let lock_path = dir.join("updater.lock");
        require_if_exists(&lock_path)?;
        let lock = OpenOptions::new().read(true).write(true).create(true).share_mode(0)
            .open(&lock_path).context("acquire exclusive updater lock")?;
        crate::windows_acl::require_protected(&lock_path)?;
        Ok(Self { dir: dir.to_owned(), agent, updater, root, server_url: config.server.url, client, _lock: lock })
    }

    fn target(&self) -> Result<&'static str> {
        if cfg!(target_arch = "x86_64") { Ok("windows-x64") }
        else { bail!("Windows x86 updates are disabled pending testing") }
    }

    fn identity(&self) -> Result<AgentIdentity> {
        let path = self.dir.join("state.json");
        crate::windows_acl::require_protected(&path)?;
        if std::fs::metadata(&path)?.len() > 4096 { bail!("agent state is too large"); }
        let identity: AgentIdentity = serde_json::from_reader(File::open(path)?).context("parse agent state")?;
        if identity.token.is_empty() { bail!("agent token is missing"); }
        Ok(identity)
    }

    fn check_trust(&self) -> Result<()> {
        crate::windows_acl::require_protected(&self.dir)?;
        for path in [&self.updater, &self.dir.join("agent.toml"), &self.dir.join("signing-state.json")] {
            crate::windows_acl::require_protected(path)?;
        }
        require_agent_or_recovery(&self.dir, &self.agent, &self.updater)?;
        if read_root(&self.dir)? != self.root { bail!("release root changed; restart the updater after manual recovery"); }
        if crate::config::Config::load()?.server.url != self.server_url {
            bail!("server URL changed; restart the updater");
        }
        crate::windows_control::require_configs(&self.agent, &self.updater)
    }

    async fn run(self, mut shutdown: watch::Receiver<bool>) -> Result<()> {
        loop {
            if *shutdown.borrow() { return Ok(()); }
            if let Err(error) = self.poll().await {
                tracing::warn!("updater: {error:#}");
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(10)) => {}
                changed = shutdown.changed() => if changed.is_err() || *shutdown.borrow() { return Ok(()); }
            }
        }
    }

    async fn poll(&self) -> Result<()> {
        self.check_trust()?;
        let target = self.target()?;
        let identity = self.identity()?;
        let mut service = WindowsAgent::new(self.dir.join("agent-ready.json"));
        let journal_path = self.dir.join("update-journal.json");
        let pin_path = self.dir.join("signing-state.json");
        let coordinator = Coordinator {
            recovery: Recovery::new(&self.dir, &self.agent, &self.updater),
            client: &self.client,
            store: SigningStore::new(&pin_path),
            root: &self.root,
            token: &identity.token,
            target,
            journal_path: &journal_path,
        };
        coordinator.poll(&mut service, require_if_exists).await
    }
}

fn require_if_exists(path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => crate::windows_acl::require_protected(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("inspect {}", path.display())),
    }
}

fn require_agent_or_recovery(dir: &Path, agent: &Path, updater: &Path) -> Result<()> {
    match std::fs::symlink_metadata(agent) {
        Ok(_) => crate::windows_acl::require_protected(agent),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let journal_path = dir.join("update-journal.json");
            crate::windows_acl::require_protected(&journal_path)?;
            let recovery = Recovery::new(dir, agent, updater);
            let journal = recovery.load()?.context("agent executable is missing without a recovery journal")?;
            if journal.component != crate::update_recovery::Component::Agent ||
                !matches!(journal.phase, crate::update_recovery::Phase::Replacing | crate::update_recovery::Phase::Restoring) {
                bail!("agent executable is missing and cannot be recovered safely");
            }
            let backup = recovery.artifacts(journal.job_id)[1].clone();
            crate::windows_acl::require_protected(&backup)
        }
        Err(error) => Err(error).context("inspect agent executable"),
    }
}
