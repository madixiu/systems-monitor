use anyhow::{bail, Context, Result};
use ed25519_dalek::{Signature, Signer};
pub use ed25519_dalek::{SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const MAX_RELEASE_BYTES: usize = 48 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Delegation {
    pub public_key: String,
    pub generation: u64,
    pub signature: String,
}

impl Delegation {
    fn payload(&self) -> Result<Vec<u8>> {
        if self.generation == 0 { bail!("invalid signing key generation"); }
        if self.public_key.len() != 64 || !self.public_key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            bail!("invalid delegated public key");
        }
        public_key(&self.public_key)?;
        Ok(format!("pak-monitor-signing-key-v1\n{}\n{}\n", self.generation, self.public_key).into_bytes())
    }

    pub fn sign(public: &VerifyingKey, generation: u64, root: &SigningKey) -> Result<Self> {
        let mut delegation = Self { public_key: hex::encode(public.to_bytes()), generation, signature: String::new() };
        delegation.signature = hex::encode(root.sign(&delegation.payload()?).to_bytes());
        Ok(delegation)
    }

    pub fn verify(&self, root: &VerifyingKey) -> Result<VerifyingKey> {
        let payload = self.payload()?;
        let signature = hex::decode(&self.signature).context("invalid delegation signature encoding")?;
        let signature = Signature::from_slice(&signature).context("invalid delegation signature")?;
        root.verify_strict(&payload, &signature).context("signing key delegation verification failed")?;
        public_key(&self.public_key)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub version: String,
    pub target: String,
    pub component: String,
    pub size: u64,
    pub sha256: String,
    pub delegation: Delegation,
    pub signature: String,
}

impl Manifest {
    fn payload(&self) -> Result<Vec<u8>> {
        let version = semver::Version::parse(&self.version).context("invalid release version")?;
        if version.to_string() != self.version { bail!("release version is not canonical"); }
        if !["windows-x64", "windows-x86"].contains(&self.target.as_str()) {
            bail!("unsupported release target");
        }
        if !["agent", "updater"].contains(&self.component.as_str()) {
            bail!("unsupported release component");
        }
        if self.size == 0 || self.size > MAX_RELEASE_BYTES as u64 {
            bail!("invalid release size");
        }
        if self.sha256.len() != 64 || !self.sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            bail!("invalid release digest");
        }
        Ok(format!("pak-monitor-release-v1\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
            self.version, self.target, self.component, self.size, self.sha256,
            self.delegation.generation, self.delegation.public_key).into_bytes())
    }

    pub fn sign(version: String, target: String, component: String, binary: &[u8], delegation: Delegation, key: &SigningKey) -> Result<Self> {
        validate_target(binary, &target)?;
        if delegation.public_key != hex::encode(key.verifying_key().to_bytes()) {
            bail!("signing key does not match delegation");
        }
        delegation.payload()?;
        let mut manifest = Self {
            version, target, component, size: binary.len() as u64,
            sha256: hex::encode(Sha256::digest(binary)),
            delegation,
            signature: String::new(),
        };
        manifest.signature = hex::encode(key.sign(&manifest.payload()?).to_bytes());
        Ok(manifest)
    }

    pub fn verify(&self, binary: &[u8], root: &VerifyingKey) -> Result<()> {
        let payload = self.payload()?;
        let key = self.delegation.verify(root)?;
        if binary.len() as u64 != self.size || hex::encode(Sha256::digest(binary)) != self.sha256 {
            bail!("release content does not match manifest");
        }
        validate_target(binary, &self.target)?;
        let signature = hex::decode(&self.signature).context("invalid signature encoding")?;
        let signature = Signature::from_slice(&signature).context("invalid signature")?;
        key.verify_strict(&payload, &signature).context("release signature verification failed")
    }
}

fn validate_target(binary: &[u8], target: &str) -> Result<()> {
    if binary.get(..2) != Some(b"MZ") { bail!("release is not a Windows executable"); }
    let offset: [u8; 4] = binary.get(0x3c..0x40).context("missing PE header offset")?
        .try_into().context("invalid PE header offset")?;
    let offset = u32::from_le_bytes(offset) as usize;
    let end = offset.checked_add(6).context("invalid PE header offset")?;
    let header = binary.get(offset..end).context("truncated PE header")?;
    let machine = u16::from_le_bytes([header[4], header[5]]);
    if &header[..4] != b"PE\0\0" || !matches!((target, machine),
        ("windows-x86", 0x014c) | ("windows-x64", 0x8664)) {
        bail!("executable architecture does not match release target");
    }
    Ok(())
}

pub fn public_key(hex_key: &str) -> Result<VerifyingKey> {
    let bytes = hex::decode(hex_key.trim()).context("invalid public key encoding")?;
    let bytes: [u8; 32] = bytes.try_into().map_err(|_| anyhow::anyhow!("invalid public key length"))?;
    VerifyingKey::from_bytes(&bytes).context("invalid public key")
}

pub fn is_newer(current: &str, candidate: &str) -> Result<bool> {
    let current = semver::Version::parse(current).context("invalid installed version")?;
    let candidate = semver::Version::parse(candidate).context("invalid release version")?;
    Ok(candidate > current)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verifies_content_and_signed_metadata() {
        let key = SigningKey::generate(&mut rand::rngs::OsRng);
        let root = SigningKey::generate(&mut rand::rngs::OsRng);
        let delegation = Delegation::sign(&key.verifying_key(), 1, &root).unwrap();
        let mut binary = vec![0; 128];
        binary[..2].copy_from_slice(b"MZ");
        binary[0x3c..0x40].copy_from_slice(&64u32.to_le_bytes());
        binary[64..68].copy_from_slice(b"PE\0\0");
        binary[68..70].copy_from_slice(&0x8664u16.to_le_bytes());
        let release = Manifest::sign("0.3.0".into(), "windows-x64".into(), "agent".into(), &binary, delegation.clone(), &key).unwrap();
        assert!(release.verify(&binary, &root.verifying_key()).is_ok());
        let mut tampered = binary.clone();
        tampered[100] = 1;
        assert!(release.verify(&tampered, &root.verifying_key()).is_err());
        let mut changed = release.clone();
        changed.target = "windows-x86".into();
        assert!(changed.verify(&binary, &root.verifying_key()).is_err());
        assert!(Manifest::sign("0.3.0".into(), "windows-x86".into(), "agent".into(), &binary, delegation, &key).is_err());
        let mut changed_key = release.clone();
        changed_key.delegation.generation = 2;
        assert!(changed_key.verify(&binary, &root.verifying_key()).is_err());
        let mut changed_component = release.clone();
        changed_component.component = "updater".into();
        assert!(changed_component.verify(&binary, &root.verifying_key()).is_err());
        let other = SigningKey::generate(&mut rand::rngs::OsRng);
        assert!(release.verify(&binary, &other.verifying_key()).is_err());
    }
}
