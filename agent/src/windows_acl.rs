use anyhow::{bail, Context, Result};
use std::os::windows::{ffi::OsStrExt, fs::MetadataExt};
use std::path::Path;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HLOCAL, LocalFree};
use windows::Win32::Security::{
    Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT},
    GetAce, IsValidAcl, IsValidSid, IsWellKnownSid, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
    DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    WinBuiltinAdministratorsSid, WinLocalSystemSid,
};
use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

struct Descriptor(PSECURITY_DESCRIPTOR);

impl Drop for Descriptor {
    fn drop(&mut self) {
        unsafe { let _ = LocalFree(HLOCAL(self.0.0)); }
    }
}

fn trusted(sid: PSID) -> bool {
    unsafe {
        IsValidSid(sid).as_bool() &&
            (IsWellKnownSid(sid, WinLocalSystemSid).as_bool() ||
             IsWellKnownSid(sid, WinBuiltinAdministratorsSid).as_bool())
    }
}

pub fn require_protected(path: &Path) -> Result<()> {
    let metadata = std::fs::symlink_metadata(path).with_context(|| format!("inspect {}", path.display()))?;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        bail!("{} must not be a reparse point", path.display());
    }
    let name: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    let mut owner = PSID::default();
    let mut dacl: *mut ACL = std::ptr::null_mut();
    unsafe {
        GetNamedSecurityInfoW(
            PCWSTR(name.as_ptr()), SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            Some(&mut owner), None, Some(&mut dacl), None, &mut descriptor,
        ).ok().with_context(|| format!("read ACL of {}", path.display()))?;
        let _descriptor = Descriptor(descriptor);
        validate_acl(owner, dacl, metadata.is_dir())
            .with_context(|| format!("unsafe permissions on {}", path.display()))?;
    }
    Ok(())
}

unsafe fn validate_acl(owner: PSID, dacl: *mut ACL, is_dir: bool) -> Result<()> {
    if !trusted(owner) || dacl.is_null() || !IsValidAcl(dacl).as_bool() {
        bail!("unsafe owner or ACL");
    }
    let mut system_full = false;
    let mut admin_full = false;
    for index in 0..u32::from((*dacl).AceCount) {
        let mut raw = std::ptr::null_mut();
        GetAce(dacl, index, &mut raw)?;
        let header = &*(raw as *const ACE_HEADER);
        match header.AceType {
            0 => {
                if usize::from(header.AceSize) < std::mem::size_of::<ACCESS_ALLOWED_ACE>() {
                    bail!("invalid access rule");
                }
                let ace = &*(raw as *const ACCESS_ALLOWED_ACE);
                let sid = PSID(std::ptr::addr_of!(ace.SidStart) as *mut _);
                if !trusted(sid) { bail!("access granted to an untrusted account"); }
                let inherited_by_files = !is_dir || header.AceFlags & 1 != 0;
                let full = ace.Mask & 0x001f01ff == 0x001f01ff;
                if full && inherited_by_files {
                    system_full |= IsWellKnownSid(sid, WinLocalSystemSid).as_bool();
                    admin_full |= IsWellKnownSid(sid, WinBuiltinAdministratorsSid).as_bool();
                }
            }
            1 => {}
            _ => bail!("unsupported access rule"),
        }
    }
    if !system_full || !admin_full {
        bail!("SYSTEM and Administrators require inheritable full control");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::BOOL;
    use windows::Win32::Security::{
        Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
        GetSecurityDescriptorDacl, GetSecurityDescriptorOwner,
    };

    fn check(sddl: &str, is_dir: bool) -> Result<()> {
        let text: Vec<u16> = std::ffi::OsStr::new(sddl).encode_wide().chain(Some(0)).collect();
        unsafe {
            let mut descriptor = PSECURITY_DESCRIPTOR::default();
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(text.as_ptr()), SDDL_REVISION_1, &mut descriptor, None,
            )?;
            let _guard = Descriptor(descriptor);
            let mut owner = PSID::default();
            let mut dacl = std::ptr::null_mut();
            let mut present = BOOL::default();
            let mut defaulted = BOOL::default();
            GetSecurityDescriptorOwner(descriptor, &mut owner, &mut defaulted)?;
            GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted)?;
            validate_acl(owner, dacl, is_dir)
        }
    }

    #[test]
    fn accepts_only_trusted_owners_and_inheritable_acl() {
        assert!(check("O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", true).is_ok());
        assert!(check("O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FR;;;WD)", true).is_err());
        assert!(check("O:WDD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", true).is_err());
        assert!(check("O:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)", true).is_err());
        assert!(check("O:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)", false).is_ok());
    }
}
