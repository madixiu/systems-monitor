use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use windows_service::service::{Service, ServiceAccess, ServiceState};
use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};

use crate::update_recovery::{Component, ServiceControl};
use crate::update_coordinator::AgentControl;

const AGENT_SERVICE: &str = "PakMonitorAgent";
const UPDATER_SERVICE: &str = "PakMonitorUpdater";

fn open(name: &str, access: ServiceAccess) -> Result<Service> {
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)?;
    Ok(manager.open_service(name, access)?)
}

pub fn require_service_config(name: &str, expected: &Path) -> Result<()> {
    let service = open(name, ServiceAccess::QUERY_CONFIG)?;
    let config = service.query_config()?;
    let command = config.executable_path.to_string_lossy();
    let expected = expected.to_string_lossy();
    let quoted = format!("\"{expected}\"");
    if !command.eq_ignore_ascii_case(&expected) && !command.eq_ignore_ascii_case(&quoted) {
        bail!("{name} executable does not match the protected installation path");
    }
    let account = config.account_name.as_ref().and_then(|value| value.to_str())
        .context("service account is unavailable")?;
    if !account.eq_ignore_ascii_case("LocalSystem") && !account.eq_ignore_ascii_case(r"NT AUTHORITY\SYSTEM") {
        bail!("{name} must run as LocalSystem");
    }
    Ok(())
}

pub fn require_configs(agent: &Path, updater: &Path) -> Result<()> {
    require_service_config(AGENT_SERVICE, agent)?;
    require_service_config(UPDATER_SERVICE, updater)
}

pub struct WindowsAgent {
    ready: PathBuf,
}

impl WindowsAgent {
    pub fn new(ready: PathBuf) -> Self { Self { ready } }

    fn service(&self) -> Result<Service> {
        open(AGENT_SERVICE, ServiceAccess::QUERY_STATUS | ServiceAccess::START | ServiceAccess::STOP)
    }

    fn require_agent(component: Component) -> Result<()> {
        if component != Component::Agent { bail!("updater self-updates are disabled"); }
        Ok(())
    }

    fn current_version(&self) -> Result<Option<String>> {
        let status = self.service()?.query_status()?;
        if status.current_state != ServiceState::Running { return Ok(None); }
        match std::fs::symlink_metadata(&self.ready) {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error).context("inspect agent readiness"),
        }
        crate::windows_acl::require_protected(&self.ready)?;
        let ready = crate::agent_ready::read(&self.ready)?;
        Ok((Some(ready.pid) == status.process_id).then_some(ready.version))
    }

    fn wait_for(service: &Service, desired: ServiceState, timeout: Duration) -> Result<()> {
        let deadline = Instant::now() + timeout;
        loop {
            let current = service.query_status()?.current_state;
            if current == desired { return Ok(()); }
            if Instant::now() >= deadline {
                bail!("agent service did not reach {desired:?}; last state was {current:?}");
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    }
}

impl ServiceControl for WindowsAgent {
    fn stop(&mut self, component: Component) -> Result<()> {
        Self::require_agent(component)?;
        let service = self.service()?;
        match service.query_status()?.current_state {
            ServiceState::Stopped => return Ok(()),
            ServiceState::StopPending => {}
            ServiceState::StartPending => {
                Self::wait_for(&service, ServiceState::Running, Duration::from_secs(90))?;
                service.stop()?;
            }
            ServiceState::Running => { service.stop()?; }
            state => bail!("cannot stop agent in state {state:?}"),
        }
        Self::wait_for(&service, ServiceState::Stopped, Duration::from_secs(180))
    }

    fn start(&mut self, component: Component) -> Result<()> {
        Self::require_agent(component)?;
        let service = self.service()?;
        match service.query_status()?.current_state {
            ServiceState::Running => return Ok(()),
            ServiceState::StartPending => {}
            ServiceState::Stopped => {
                match std::fs::remove_file(&self.ready) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error).context("remove stale agent readiness"),
                }
                service.start::<&str>(&[])?;
            }
            state => bail!("cannot start agent in state {state:?}"),
        }
        Self::wait_for(&service, ServiceState::Running, Duration::from_secs(90))
    }

    fn healthy(&mut self, component: Component, expected_version: &str) -> Result<bool> {
        Self::require_agent(component)?;
        let deadline = Instant::now() + Duration::from_secs(90);
        loop {
            match self.current_version() {
                Ok(Some(version)) if version == expected_version => return Ok(true),
                Ok(_) => {}
                Err(error) => tracing::warn!("check agent readiness: {error:#}"),
            }

            if Instant::now() >= deadline { return Ok(false); }
            std::thread::sleep(Duration::from_secs(2));
        }
    }
}

impl AgentControl for WindowsAgent {
    fn running_version(&self) -> Result<Option<String>> {
        self.current_version()
    }
}
