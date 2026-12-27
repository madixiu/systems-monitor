# Windows agent updater deployment

Test on one noncritical Windows x64 computer first. Complete the
[pilot checklist](./WINDOWS-UPDATE-PILOT.md) before deploying broadly.

## Files and trust

Place the following files in the protected NETLOGON folder configured in
[agent/deploy-agent.ps1](./agent/deploy-agent.ps1):

```text
pak-monitor-agent.exe
pak-monitor-updater.exe
agent.toml
release-root.pub
deploy-agent.ps1
```

`release-root.pub` is the release-signing **root public key**, not the HTTPS
CA certificate. Its contents must match `release_public_key` in the server's
`server.toml`. The manifest and signed executable for each release are
uploaded to the dashboard, not copied into the client folder. Never put
private signing keys in NETLOGON or on clients.

Computer accounts need read access to the share. Restrict changes to trusted
administrators: the bootstrap script installs executables and a trust anchor
from this location as SYSTEM. Ensure clients trust the HTTPS CA separately.

## Bootstrap behavior

Run the script with Windows PowerShell 5.1 as SYSTEM through a computer
startup GPO, or manually as an administrator on the pilot. It:

- Installs the executable, updater, configuration and root public key **only
  when missing**. It does not replace existing files on a hash change.
- Never replaces `state.json` or `signing-state.json`, and initializes signing
  state only for a new updater installation. A missing signing state on an
  existing updater requires manual investigation.
- Rejects a conflicting existing root key and leaves trust recovery to an
  administrator.
- Creates the missing services as automatic LocalSystem services and starts
  them. It does not change an existing agent service's account or path.
- Leaves an already installed updater and its services untouched on future
  runs. Agent releases are then managed through the dashboard; the updater
  binary and client configuration are maintained manually.

For an existing installation, the folder and sensitive files must already
have trusted ownership and ACLs before running the script. It refuses to
promote files from an untrusted directory to a SYSTEM service. Secure them
only after verifying their contents, using the requirements in the
[README](./README.md#deployment). The script sets the required ACLs on a
new installation and its newly copied files.

Existing agents are deliberately **not upgraded** by this script. If an old
agent lacks update support, upgrade it manually while preserving `state.json`,
then restart it. Changing the NETLOGON configuration does not update an
existing client's `agent.toml`.

Publish the updated script and files to NETLOGON before a test reboot. A
computer startup script runs at startup; `gpupdate /force` alone does not
guarantee it runs immediately. For a manual test, run the script as an
administrator, then inspect both services and Windows event logs.

## Publishing a release

Configure the server with the root public key and restart it. Build an agent
whose compiled version is newer than the pilot's version, sign its manifest
with the delegated release key, and upload the binary and manifest through
the administrator **RELEASES** panel. The server verifies both before adding
the release. In the client drawer, select a release matching the client's
reported target and queue it.

The client must report its update capability on a heartbeat while the updater
is running. Windows x86 updates are disabled. The server rejects releases that
are not newer or whose signing generation is retired. See
[README](./README.md#deployment) for signing commands and
[WINDOWS-UPDATE-PILOT.md](./WINDOWS-UPDATE-PILOT.md) for verification.
