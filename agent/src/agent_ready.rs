use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;

use crate::update::replace_file;

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Ready {
    pub pid: u32,
    pub version: String,
}

pub fn write(path: &Path) -> Result<()> {
    let parent = path.parent().context("ready file has no parent")?;
    let temp = parent.join(format!(".agent-ready-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
        serde_json::to_writer(&mut file, &Ready { pid: std::process::id(), version: env!("CARGO_PKG_VERSION").into() })?;
        file.flush()?;
        drop(file);
        replace_file(&temp, path)?;
        Ok(())
    })();
    if result.is_err() && temp.exists() {
        if let Err(error) = std::fs::remove_file(&temp) {
            tracing::warn!(%error, "could not remove temporary agent readiness file");
        }
    }
    result
}

pub fn read(path: &Path) -> Result<Ready> {
    let file = std::fs::File::open(path).context("open agent readiness file")?;
    if file.metadata()?.len() > 1024 { bail!("agent readiness file is too large"); }
    serde_json::from_reader(file).context("parse agent readiness file")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ready_file_identifies_running_binary_and_rejects_bad_data() {
        let dir = std::env::temp_dir().join(format!("pak-ready-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("ready.json");
        write(&path).unwrap();
        let ready = read(&path).unwrap();
        assert_eq!(ready.pid, std::process::id());
        assert_eq!(ready.version, env!("CARGO_PKG_VERSION"));
        std::fs::write(&path, "invalid").unwrap();
        assert!(read(&path).is_err());
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
