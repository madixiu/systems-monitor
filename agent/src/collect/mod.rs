pub mod console_user;
pub mod disks;
pub mod peripherals;
pub mod software;
pub mod wmi;

use anyhow::Result;
use chrono::Utc;
use uuid::Uuid;

use crate::types::{Report, SystemInfo};
pub use console_user::current_console_user;

pub fn uptime_secs() -> Result<i64> {
    Ok(wmi::real_uptime_secs())
}

pub fn collect_sync(agent_id: Uuid) -> Result<Report> {
    let mut sys = SystemInfo::default();

    macro_rules! try_collect {
        ($label:expr, $block:expr) => {
            if let Err(e) = $block {
                tracing::warn!("collect {}: {:#}", $label, e);
            }
        };
    }

    // WMI can fail transiently (e.g. at boot); retry, and never send an empty report.
    let mut attempt = 0;
    let com = loop {
        attempt += 1;
        match wmi::ComGuard::new() {
            Ok(c) => break c,
            Err(e) if attempt < 3 => {
                tracing::warn!("init WMI (attempt {attempt}): {:#}", e);
                std::thread::sleep(std::time::Duration::from_secs(5));
            }
            Err(e) => {
                tracing::error!("init WMI: {:#}", e);
                return Err(e.context("init WMI; skipping report"));
            }
        }
    };
    let conn = com.conn();

    if let Err(e) = wmi::fill_system(conn, &mut sys) {
        return Err(e.context("collect system; skipping report"));
    }
    peripherals::fill(conn, &mut sys);
    try_collect!("network",  wmi::fill_network(conn, &mut sys));
    try_collect!("updates",  wmi::fill_updates(conn, &mut sys));
    try_collect!("disks",    disks::fill(&mut sys));
    try_collect!("software", software::fill(&mut sys));

    match current_console_user() {
        Ok(user) => sys.console_user = user,
        Err(e) => {
            sys.console_user = None;
            tracing::warn!("collect console user: {e:#}");
        }
    }

    Ok(Report {
        agent_id,
        collected_at: Utc::now(),
        refresh_generation: None,
        system: sys,
    })
}
