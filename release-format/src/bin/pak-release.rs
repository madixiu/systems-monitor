use anyhow::{bail, Context, Result};
use ed25519_dalek::SigningKey;
use pak_monitor_release::{Delegation, Manifest, MAX_RELEASE_BYTES};
use std::io::Write;
use std::path::Path;

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [command, private, public] if command == "keygen" => keygen(private, public),
        [command, root, public, generation, output] if command == "delegate" => {
            let root = read_private(root)?;
            let public = pak_monitor_release::public_key(&std::fs::read_to_string(public).context("read public key")?)?;
            let generation = generation.parse::<u64>().context("invalid generation")?;
            let delegation = Delegation::sign(&public, generation, &root)?;
            write_new(output, &serde_json::to_vec_pretty(&delegation)?, false)?;
            println!("Authorized release-signing key generation {generation}.");
            Ok(())
        }
        [command, private, delegation, version, target, component, binary, output] if command == "sign" => {
            let key = read_private(private)?;
            let delegation: Delegation = serde_json::from_slice(&std::fs::read(delegation).context("read delegation")?)
                .context("parse delegation")?;
            let metadata = std::fs::metadata(binary).context("read binary metadata")?;
            if metadata.len() > MAX_RELEASE_BYTES as u64 { bail!("binary exceeds size limit"); }
            let content = std::fs::read(binary).context("read binary")?;
            let manifest = Manifest::sign(version.clone(), target.clone(), component.clone(), &content, delegation, &key)?;
            write_new(output, &serde_json::to_vec_pretty(&manifest)?, false)?;
            println!("Signed {} for {}", version, target);
            Ok(())
        }
        _ => bail!("usage: pak-release keygen <private-key-file> <public-key-file>\n       pak-release delegate <root-private-key> <release-public-key> <generation> <delegation-output>\n       pak-release sign <release-private-key> <delegation> <version> <windows-x64|windows-x86> <agent|updater> <binary> <manifest-output>"),
    }
}

fn read_private(path: &str) -> Result<SigningKey> {
    let text = std::fs::read_to_string(path).context("read private key")?;
    let bytes = hex::decode(text.trim()).context("decode private key")?;
    let bytes: [u8; 32] = bytes.try_into().map_err(|_| anyhow::anyhow!("invalid private key length"))?;
    Ok(SigningKey::from_bytes(&bytes))
}

fn keygen(private: &str, public: &str) -> Result<()> {
    if Path::new(private) == Path::new(public) { bail!("key paths must differ"); }
    let key = SigningKey::generate(&mut rand::rngs::OsRng);
    write_new(private, hex::encode(key.to_bytes()).as_bytes(), true)?;
    if let Err(error) = write_new(public, hex::encode(key.verifying_key().to_bytes()).as_bytes(), false) {
        eprintln!("Private key was created at {private}; public key creation failed. Preserve or securely remove it.");
        return Err(error);
    }
    println!("Created signing key pair. Keep the private key offline and protected.");
    Ok(())
}

fn write_new(path: &str, content: &[u8], private: bool) -> Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(not(unix))]
    if private { bail!("generate private keys on a Unix host with a protected filesystem"); }
    let mut file = options.open(path).with_context(|| format!("create {path}"))?;
    file.write_all(content).with_context(|| format!("write {path}"))?;
    Ok(())
}
