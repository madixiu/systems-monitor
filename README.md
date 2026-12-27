# Systems Monitor

Systems Monitor collects hardware, operating system, storage, network, and installed-software inventory from Windows and Linux computers. A central service stores reports in PostgreSQL and provides a web dashboard for viewing and managing monitored systems.

## Components

- **Agent (`agent/`)** — collects system information, enrolls with the server, sends periodic heartbeats, and submits inventory reports. Linux agents can run as a foreground process or systemd service; Windows agents support running as a Windows service or in console mode.
- **Server (`server/`)** — Rust HTTP API backed by PostgreSQL. It handles agent enrollment and reports, dashboard accounts, external API-key authentication, live event streaming, and data exports. Database migrations run when the server starts.
- **Dashboard (`dashboard/`)** — React application for browsing system inventory, monitoring agent status, requesting refreshes, managing maintenance state and notes, and exporting data.

## Requirements

- Rust toolchain with Cargo
- Node.js and npm
- PostgreSQL
- Windows or Linux for the corresponding agent build
- A reverse proxy such as nginx for production deployments

## Build

Build the server:

```sh
cd server
cargo build --release
```

Build the agent for the current host platform:

```sh
cd agent
cargo build --release
```

To cross-compile, install the Rust target and any required platform linker/toolchain, then pass the target triple to Cargo:

```sh
cargo build --release --target <rust-target-triple>
```

Build the dashboard:

```sh
cd dashboard
npm ci
npm run build
```

The compiled dashboard is written to `dashboard/dist/`.

## Configuration and local development

### Server

Create `server/server.toml` from `server/server.toml.sample`. Set the listener address, PostgreSQL connection URL, and log level. Keep database credentials out of source control.

The server looks for `server.toml` in its working directory and then beside the executable. Start PostgreSQL, then run the server from the `server/` directory:

```sh
cargo run
```

The server applies database migrations during startup. The health endpoint is available at `/health`.

Before the first dashboard login, create an initial administrator interactively on the server:

```sh
cd server
cargo run --release -- bootstrap-admin <username>
```

The command prompts for the password without echoing it and only works before any dashboard users exist. Passwords must be at least 12 bytes. Configure `dashboard_origin` to the exact HTTPS browser origin without a trailing slash, and bind the application server to a loopback address behind the HTTPS proxy. The administrator can then create local Viewer, Operator, and Administrator accounts in the dashboard. Viewers can read inventory; Operators can also ping, refresh, remove systems, change maintenance, and add notes; Administrators can additionally manage accounts, keys, settings, and agent tokens. Editing an account ends its existing sessions. At least one administrator must remain enabled.

Existing API keys remain valid for `/api/v1/external/systems` but no longer authenticate dashboard endpoints or its event stream. Migrate any integrations that used dashboard endpoints before deploying this change. Dashboard sessions require the dashboard and API to share the configured HTTPS origin.

### Agent

Create an `agent.toml` in the agent's platform configuration directory, using this structure:

```toml
[server]
url = "https://<server-host>"
enrollment_secret = "<shared-enrollment-secret>"

[interval]
heartbeat_secs = 180
report_secs = 86400

[log]
level = "info"
```

Set the server URL to the address reachable by the monitored computers. Use the same enrollment secret configured on the server. Keep this secret private and do not commit it.

`heartbeat_secs` controls the regular heartbeat interval. Agents version 0.2.0 and later also keep a long-poll request open to receive a forced-refresh request promptly; the full report may still take time to collect. A disconnected agent processes a pending refresh when it reconnects. Older agents process it on their next heartbeat. Set the server's offline threshold above the heartbeat interval to allow for network delays. A reverse proxy must allow the agent command request to remain open for at least 25 seconds.

The system drawer's PING button sends one ICMP ping from the server to the first recorded IP address, with a four-second server-side deadline, and updates the system status light immediately. The server also checks systems whose last heartbeat is over five minutes old, with at most 16 concurrent pings and at least one minute between checking batches. The newest ping or heartbeat determines the dashboard's system status; a ping result expires after ten minutes, a later heartbeat supersedes it, and maintenance takes precedence. Ping errors do not count as a failed reply. A reply indicates network reachability, not agent health; firewalls or a stale address can prevent a reply. The server requires the `ping` executable. FORCE REFRESH requests an inventory report separately. The AGENT column shows the last reported agent version and a heartbeat icon: green for a recent heartbeat, red when no heartbeat has been received within the configured offline threshold or none has ever been received, and amber when heartbeat data is unavailable. This icon is independent of ping and full reports; hover to see the last heartbeat time. Older agents show an unknown version, and heartbeat status is not a full health check.

Agents observe uptime and console or remote sessions at each heartbeat. The dashboard retains the last user seen and marks the session as signed in, signed out, or unknown. Windows disconnected sessions are still signed in; Linux relies on sessions reported by `who`. Status is unknown when observation fails, the agent is offline, or an older agent has not sent session information. On first enrollment, status may remain unknown until the heartbeat following the first report. Changes between heartbeats may not be observed, and a user already cleared from the database cannot be recovered. Uptime is estimated from the most recent boot observation and stops advancing once the agent is offline.

On Linux, build and run the agent with:

```sh
cd agent
cargo run --release
```

On Windows, run the installed service for normal operation. To run interactively for troubleshooting, pass `--console` to the agent executable.

Windows full reports include present Plug and Play monitors (with EDID model, serial and native resolution) and imaging devices (which can include scanners and cameras). The report also includes printer queues visible to the agent's account, including network/shared queues, except queues Windows reports as offline via PrinterStatus. Printer queue status does not reliably establish whether the physical printer is connected; virtual queues may also appear. Network scanners not exposed as present Plug and Play imaging devices are not discovered. Per-user printer connections belonging to other accounts may not be visible to the service. Missing or failed collection is displayed as unavailable rather than an empty inventory. The inventory reflects the last full report, not a live device scan. Linux and older agents do not report peripherals.

The server stores searchable peripheral rows in `system_peripherals`, alongside the original full report. Migration 0006 backfills existing peripheral reports and migration 0007 clears stored peripheral data (including keyboards and mice, which are no longer collected); subsequent reports replace the rows for that system, including removing rows when inventory is unavailable. The dashboard can filter systems by peripheral type and case-insensitive name prefix; both criteria must match the same peripheral. The systems API supports the same filters using `peripheral_kind` (`printer`, `monitor`, or `imaging`) and `peripheral_name`. Results follow the existing systems-list pagination and dashboard limit.

The dashboard's **MONITORS** button shows reported displays for each system alongside its last-seen console user and session status. This user is not necessarily the monitor's owner. Click the MONITORS column heading to sort by display count; unavailable inventory remains last. The view uses the current system filters and the last full report, distinguishes unavailable inventory from no displays, and follows the dashboard's 2,000-system limit.

The **PRINTERS** and **SCANNERS** buttons provide separate inventories with the same system filters and sortable device counts. SCANNERS lists all reported imaging devices, which may include cameras. Printer names are displayed without parenthesized queue details. Connection badges use reported queue properties and port names: USB indicates a USB port, SHARED NETWORK a remote/shared queue, NETWORK a WSD or other recognized network port, and UNKNOWN insufficient evidence. A printer shared *by* the current computer can still be USB. These badges do not verify physical availability, and the original report is not modified.

The dashboard hides known virtual printer queues (including RustDesk, AnyDesk and common PDF/XPS printers) and known virtual scanners from the peripheral views, device counts, system drawer, and dashboard peripheral filters. Detection uses reported names and remote-desktop driver names, so unrecognized software devices may still appear. The server API and stored reports retain the original inventory.

Within each system, duplicate printer entries with the same normalized name, port, server and network status are shown once; when no port is reported, only entries with the same full name and driver are combined. Different ports or servers remain separate because the reports cannot reliably prove that they refer to the same physical printer.

### Dashboard

Use the state buttons to filter systems by online, offline, or maintenance status. The X in the search field resets the search and all filters. The OS filter groups Windows editions by version (including Windows Server releases) and Linux distributions under Linux; other reported operating systems retain their names.

Click a systems table heading to sort, including AGENT. Agent versions sort numerically with unknown versions last. Operators and Administrators can use **EXPORT EXCEL** to download the current filtered systems table in its displayed order; the workbook includes system status and readable user-session and agent-heartbeat statuses. The export reflects the current dashboard snapshot, including its initial 2,000-system retrieval limit, and reports an error rather than silently truncating oversized exports. The existing `/api/v1/export` endpoint is also restricted to Operators and Administrators; Viewer integrations using it must be updated.

Configure the dashboard's `VITE_API_URL` environment variable to the server API origin. For local development, for example:

```sh
cd dashboard
VITE_API_URL=http://127.0.0.1:8080 npm run dev
```

In production, set `VITE_API_URL` to the browser-accessible API origin when building the dashboard, then serve the build and route API requests through a reverse proxy to the server. Keep the dashboard and API on the same origin when practical. The current dashboard falls back to a configured default when `VITE_API_URL` is empty, so do not leave it empty for a deployment.

The supplied nginx configuration uses `https://systems-monitor.pak` and redirects HTTP to HTTPS. Before enabling it, obtain an internal-CA certificate with `systems-monitor.pak` in its DNS subject alternative names, install it as `/etc/nginx/certs/systems-monitor.crt` and its private key as `/etc/nginx/certs/systems-monitor.key`, and protect the private key from unprivileged access. The certificate file must also include any required intermediate certificates. Distribute the CA root to the trusted certificate stores of all agent computers and dashboard clients, for example through computer GPO. Ensure DNS resolves the hostname to the proxy. The agent uses the operating system's certificate store. Bind the server to `127.0.0.1:8080` when nginx runs on the same host, then test the nginx configuration before reloading it. Set `VITE_API_URL=https://systems-monitor.pak` explicitly when building the dashboard; Vite's local environment file can otherwise override production defaults. Update the agent configuration URL during the planned bootstrap deployment. Do not deploy the supplied nginx configuration until the certificate files and trusted CA are in place. The HTTP redirect does not preserve old agents' POST requests: switching the proxy before their configurations are migrated will interrupt their reporting.

The local `deploy.sh` builds the server and dashboard for that HTTPS origin by default and checks the existing nginx configuration and HTTPS endpoint before and after deployment; it does not install or change nginx configuration or certificates. Repeat deployments reuse dashboard dependencies only when the package manifests, Node.js and npm versions match the previous install and the installed dependency tree passes `npm ls`; otherwise they run `npm ci`. Remove `dashboard/node_modules/.pak-deploy-dependencies` to force a clean install. HTTPS checks run with `curl` on the deployment computer and connect to the SSH target's hostname or IP while verifying the certificate for `VITE_API_URL`. If the SSH target is an alias that cannot be resolved locally, set `DEPLOY_HTTPS_HOST` to the server's reachable hostname or IPv4 address. The deployment computer must trust the issuing CA; alternatively set `LOCAL_CA_CERT` to a readable local CA certificate. The old remote-only `REMOTE_CA_CERT` setting is no longer accepted. Database migrations are not rolled back if deployment fails, so back up the database first.

The script requires `rsync` on the remote server and checks for it before transfer. It reuses one SSH connection for staging and transfer; SSH and remote sudo can still require separate authentication. If deployment or local post-deployment checks fail, it attempts rollback and retains the remote staging directory and any backups for diagnosis. Check the service status and retained files before retrying or removing that directory.

The dashboard's event stream is a persistent connection shared by updates from all agents. It sends a keepalive comment every 15 seconds when idle; heartbeat events arrive whenever any agent reports in, so the stream's event frequency is not the heartbeat interval of a single agent.

Use the palette selector in the dashboard header to choose a theme, including the original terminal themes, Dracula, Nord, Gruvbox, Tokyo Night, Catppuccin Mocha, One Dark, Solarized Dark, Monokai, and GitHub Dark. The selection is saved in the browser.

## Deployment

For production, run the server as a managed service, use PostgreSQL with appropriate backups, and place a reverse proxy in front of the API and dashboard. Bind the server to loopback when the proxy is on the same host, and configure TLS at the proxy. Restrict network access to only the required services.

Install agents as managed services so they start automatically and can recover after a restart. On Windows, the included deployment script bootstraps missing updater components through a computer startup policy; existing executables and configuration are preserved. Keep the agent's local `state.json` when updating the executable or configuration; it contains the existing enrollment identity. Test updates on a small group of computers before a broad rollout.

The command channel and version reporting require agent 0.2.0 or later. Dashboard-triggered installation additionally requires the manually installed update-capable agent and updater described below; older agents still need an external deployment method.

Administrators can upload signed release metadata and the associated Windows binary through the dashboard's RELEASES panel. Generate the offline root and a separate release-signing key on a protected Unix workstation. Keep both private files away from the server and NETLOGON:

```sh
cargo run --release --manifest-path release-format/Cargo.toml --bin pak-release -- keygen root-private.key root-public.key
cargo run --release --manifest-path release-format/Cargo.toml --bin pak-release -- keygen release-private.key release-public.key
cargo run --release --manifest-path release-format/Cargo.toml --bin pak-release -- delegate root-private.key release-public.key 1 release-delegation.json
cargo run --release --manifest-path release-format/Cargo.toml --bin pak-release -- sign release-private.key release-delegation.json 0.4.0 windows-x64 agent agent.exe agent-manifest.json
```

Use `windows-x86` for a 32-bit build, but x86 update jobs are blocked until testing on a real x86 machine is completed and the block is explicitly removed. Install the root public key's hexadecimal contents in `server.toml` as `release_public_key`. To rotate the release-signing key, generate a new pair and authorize it with a strictly higher generation. The server verifies the delegation, manifest signature, executable content and architecture before accepting an upload. A rotation cancels queued or downloading jobs but cannot stop one already installing. Updater self-updates are disabled; maintain the updater manually. Loss or compromise of the offline root requires manually replacing its trust anchor. The release version must match the compiled agent version; the updater checks the new agent's heartbeat before accepting an installation.

The Windows updater service is implemented but **must not be deployed broadly before the x64 pilot** verifies real Windows service controls, ACLs, CA trust, rollback and reboot recovery. For the one-time manual installation, build both agent binaries and place `pak-monitor-agent.exe`, `pak-monitor-updater.exe`, `agent.toml`, and the offline root public key as `release-root.pub` in `C:\ProgramData\PakMonitor`. Keep the existing `state.json` so the agent retains its identity. Configure both `PakMonitorAgent` and `PakMonitorUpdater` as automatic LocalSystem services using those exact executable paths. The installation directory and its security-sensitive files must not be reparse points; their owner must be SYSTEM or BUILTIN\Administrators, and their ACLs must grant full control only to SYSTEM and BUILTIN\Administrators. The directory's full-control rules must inherit to files. The updater refuses to start or process jobs if these conditions are not met. After securing the directory and public key, run `pak-monitor-updater.exe --init-signing-state` **once** as an administrator. Preserve `signing-state.json` thereafter; resetting it discards replay protection and is only appropriate during deliberate trust recovery.

Set the agent URL to the trusted HTTPS endpoint and ensure the internal CA is trusted on the machine. The updater polls for queued work, verifies releases, and only reports success after the new agent sends a heartbeat. If startup fails or a replacement is interrupted, it attempts to restore the prior executable; errors require investigation and the journal is retained for retry. The agent and updater write diagnostic information to their respective logs in the installation directory; updater startup failures also go to the Windows Application event log. Do not run an old deployment script that overwrites the agent binary after dashboard updates. The updated bootstrap script preserves existing executables, configuration and signing state; see [AGENT-UPDATE.md](./AGENT-UPDATE.md).

After an update, deploy the rebuilt server and dashboard and restart the server to apply any new migrations. Deploy updated agents separately; they read their heartbeat interval at startup.

See the deployment guides for detailed platform-specific procedures:

- [Server and dashboard deployment](./deploy.md)
- [Linux agent deployment](./deploy_linux.md)
- [Windows agent update rollout](./AGENT-UPDATE.md)

## Security notes

- Use strong, unique secrets and API keys. Do not commit credentials or populated configuration files.
- Use HTTPS for agent-to-server and dashboard-to-server traffic outside trusted local development.
- Bind the server to a private interface or loopback when it is behind a reverse proxy; do not expose its application port unnecessarily.
- Restrict access to configuration files containing database credentials, API keys, or the enrollment secret.
- Preserve agent state during upgrades to avoid unnecessary re-enrollment.



## License

This project is licensed under the **GNU General Public License v3.0**.

See the [LICENSE](LICENSE) file for the full text.
