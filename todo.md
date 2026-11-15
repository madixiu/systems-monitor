You are 100% right. This is a classic enterprise software design flaw known as **"Hardcoded Configuration" vs. "Dynamic Configuration"**. 

In endpoint management (like CrowdStrike, Datadog, or SCCM), the local `agent.toml` is only used for **bootstrapping** (Server URL + Enrollment Secret). All operational settings (heartbeat interval, report interval, feature toggles) are pulled dynamically from the server.

Here is how we fix your pain point, plus a few high-value features to elevate this to a true enterprise tool.

---

### 1. The Fix: Dynamic Agent Configuration (Top Priority)
Right now, if you change `report_secs` in your server database, the agent doesn't know unless you edit `agent.toml` and restart it. Let's change the flow:

*   **New API Endpoint:** `GET /api/v1/agent/config` (Authenticated with the agent's token).
*   **Server logic:** The server reads the settings from the DB (e.g., `heartbeat_interval_secs`, `report_interval_secs`) and returns JSON to the agent.
*   **Agent logic:** 
    1. On startup, agent enrolls, then immediately fetches this config.
    2. On every heartbeat response, the server can include a `config_version` or the full config block.
    3. If the agent sees the config changed, it updates its in-memory variables *without* needing a service restart. 
*   **Result:** You change the reporting interval in the dashboard, and all 400 agents adapt automatically within 5 minutes.

---

### 2. Dashboard Bulk Actions (Admin Experience)
If you have 400 machines, clicking "Maintenance Mode" one by one is painful. 
*   **Add checkboxes** to the left of the table.
*   **Floating action bar:** When items are selected, show a bar at the bottom: `[ 12 selected ] -> [ Force Refresh ] [ Maintenance Mode ] [ Clear Selection ]`.
*   **Backend:** Modify your API to accept an array of `agent_ids` for these actions instead of just one.

---

### 3. Remote Command Execution (RTR)
The ultimate sysadmin feature: **Remote Terminal Response**.
*   **How:** Add a new tab in the System Drawer called `CONSOLE`.
*   **UI:** A simple input field `C:\> _`. You type a command (`ipconfig`, `systeminfo`, `df -h`).
*   **Agent:** Instead of waiting for the next heartbeat, the server flags a `pending_command` for that agent. The agent picks it up on the next heartbeat, executes it, and sends the stdout/stderr back in the next ingest or via a separate POST.
*   **Value:** You can troubleshoot a machine instantly without RDP or SSH. 

---

### 4. Alerting & Thresholds (Security & Ops)
Your dashboard is currently a "pull" system. You have to look at it to see if something is wrong. Let's make it a "push" system.
*   **Thresholds:** Let admins define rules in the dashboard (e.g., "Alert if Disk C: < 10%", "Alert if Pending Reboot is true", "Alert if Memory > 95%").
*   **Notification Channels:** Add a webhook integration (Microsoft Teams, Slack, or even Discord). 
*   **Server logic:** Whenever an ingest comes in, evaluate the JSON against the rules. If it fails, push a notification to the webhook.

---

### 5. Agent Auto-Update Mechanism
Since you are cross-compiling the `.exe`, updating 400 machines manually via GPO/SMB is a nightmare.
*   **Server:** Host the latest `pak-monitor-agent.exe` on the Debian server (e.g., `http://192.168.12.200/downloads/latest`).
*   **Agent:** Whenever it reports, it checks its current version against the server's latest version. 
*   **Update:** If the server has a newer version, the agent downloads it to a temp folder, runs a batch script to replace itself, and restarts the service. 
*   **Result:** You just drop the new `.exe` on the server, and the entire fleet updates itself silently.

---

### 6. Centralized Event Log Collection
You already have a heartbeat mechanism. Extend it to grab the **last 5 Windows Event Log errors** (or Linux `syslog` errors) and send them to the server. 
*   Store them in a new `system_events` table.
*   Show them in a new tab in the drawer. 
*   This lets you spot failing drives, crashing apps, or failed login attempts right from the dashboard.

---

### Where should we start?
I highly recommend we tackle **#1 (Dynamic Configuration)** right now. It solves your immediate pain point and makes testing new features (like changing the interval) effortless. 

If you agree, give me:
1. Your current `agent/src/config.rs`
2. Your current `agent/src/main.rs` (or `linux_main.rs` / `windows_main.rs` depending on how you structured it)
3. Your current `agent/src/report.rs`

And I will write the code to make the agents dynamically fetch their config from the server.