# Windows agent update: pilot checklist

Test on **one noncritical Windows 11 x64 computer** first. Do not deploy broadly until the pilot passes.

## 1. Prepare the server

1. Back up the database and current server configuration.
2. Deploy the updated server and dashboard. Restart the server so its database changes are applied, and sign in as an administrator.
3. Prepare the HTTPS certificate and make sure `https://systems-monitor.pak` works and is trusted by the test computer. Coordinate the switch from HTTP: the supplied redirect can interrupt older agents that still use HTTP.
4. Create the release-signing keys and configure the server with the root **public** key. Keep the private keys in a secure place, off the server and shared deployment folders. See the [README](./README.md#deployment) for the key and server setup.

## 2. Install on the test computer

1. Stop the existing agent service and back up its folder, especially `state.json`. Keep the existing identity; do not delete or replace this file.
2. Manually install the new agent and updater executables in `C:\ProgramData\PakMonitor`. Keep `agent.toml` there and set its server URL to the trusted HTTPS address.
3. Place the same root public key in that folder as `release-root.pub`. Restrict the folder and sensitive files to SYSTEM and Administrators, as described in the [README](./README.md#deployment).
4. Configure `PakMonitorAgent` and `PakMonitorUpdater` as automatic Windows services running as LocalSystem. Initialize the signing state **once**, as described in the README, then start the updater and agent services.
5. In the dashboard, confirm the computer is online and shows agent version **0.3.0**. Wait for its next heartbeat to report update capability.

## 3. Test an update

1. Build a newer Windows x64 agent, for example **0.4.0**, and create its signed manifest. The version in the manifest must match the version built into the agent; the existing 0.3.0 executable cannot be used as a 0.4.0 update.
2. In the administrator dashboard, open **RELEASES** and upload the new executable and its signed manifest.
3. Open the test computer, select the new release under **AGENT UPDATES**, and click **QUEUE UPDATE**.
4. Watch the update status. Confirm it reaches **succeeded**, the computer remains online, and the dashboard shows the new version.
5. On the test computer, also check offline queuing, failed-start rollback, and recovery after an interrupted update or reboot. Stop and investigate any failure before continuing.

Preserve both `state.json` and `signing-state.json` on future installs. Do not run a deployment script that overwrites the agent after a dashboard update. The updater itself is maintained manually, and Windows x86 updates remain disabled.
