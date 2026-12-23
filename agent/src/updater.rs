#[cfg(target_os = "windows")]
mod agent_ready;
#[cfg(target_os = "windows")]
mod config;
#[cfg(target_os = "windows")]
mod update;
#[cfg(target_os = "windows")]
mod update_coordinator;
#[cfg(target_os = "windows")]
mod update_recovery;
#[cfg(target_os = "windows")]
mod updater_windows;
#[cfg(target_os = "windows")]
mod windows_acl;
#[cfg(target_os = "windows")]
mod windows_control;

#[cfg(target_os = "windows")]
fn main() -> anyhow::Result<()> {
    updater_windows::run()
}

#[cfg(not(target_os = "windows"))]
fn main() {
    eprintln!("The updater is supported only on Windows.");
    std::process::exit(1);
}
