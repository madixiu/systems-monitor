import { fmtBytes, fmtPct, osFilterGroup, relTime, userSessionStatus } from "./format";
import { matchesVisiblePeripheral } from "./peripherals";

export function systemStatus(system) {
  if (!system.reported_at) return "new";
  if (system.maintenance) return "maintenance";
  return system.live_state === "online" ? "online" : "offline";
}

export function heartbeatStatus(system, now = Date.now()) {
  if (!Object.hasOwn(system, "heartbeat_at")) return "unknown";
  if (system.heartbeat_at === null) return "offline";
  const heartbeat = Date.parse(system.heartbeat_at);
  const threshold = system.offline_threshold_secs;
  if (!Number.isFinite(heartbeat) || typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0) return "unknown";
  return now - heartbeat <= threshold * 1000 ? "online" : "offline";
}

export function tableValues(system) {
  const drive = (system.drives || []).find((item) => item.is_system);
  const free = drive?.free ?? system.system_drive_free;
  const total = drive?.total ?? system.system_drive_total;
  const rawUser = system.console_user || "";
  const cpu = system.cpu_model;
  return {
    status: systemStatus(system),
    hostname: `${system.computer_name || ""}${system.maintenance ? " [MAINT]" : ""}`,
    ip: system.ip_addresses?.[0] || "—",
    mac: system.mac_addresses?.[0]?.toUpperCase() || "—",
    rawUser,
    user: rawUser.includes("\\") ? rawUser.split("\\").pop() : rawUser || "—",
    session: userSessionStatus(system),
    os: [system.os_name, system.os_build].filter(Boolean).join(" "),
    cpu: cpu ? cpu.replace(/\(R\)|\(TM\)|CPU|@.*$/gi, "").replace(/\s+/g, " ").trim().slice(0, 28) : "—",
    ram: fmtBytes(system.ram_bytes),
    disk: fmtPct(free, total),
    free,
    total,
    lastSeen: relTime(system.last_seen),
    agent: system.agent_version ? `v${system.agent_version}` : "unknown",
    heartbeat: heartbeatStatus(system),
  };
}

export function tableExportRows(systems) {
  return systems.map((system) => {
    const value = tableValues(system);
    return [
      value.status, value.hostname, value.ip, value.mac,
      `${value.user} (${value.session})`, value.os, value.cpu, value.ram,
      value.disk, value.lastSeen, `${value.agent} (${value.heartbeat})`,
    ];
  });
}

export function filterSystems(systems, filter, peripheralSearch, peripheralReady) {
  const q = filter.q.trim().toLowerCase();
  const peripheralActive = Boolean(filter.peripheralKind || filter.peripheralName.trim());
  return systems.filter((s) => {
    if (peripheralActive && (!peripheralReady || !peripheralSearch.ids.has(s.agent_id))) return false;
    if (peripheralActive && !matchesVisiblePeripheral(s.peripherals, filter.peripheralKind, filter.peripheralName)) return false;
    if (q) {
      const hay = [s.computer_name, s.fqdn, s.domain, s.console_user, ...(s.ip_addresses || []), ...(s.mac_addresses || [])]
        .join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (filter.domain && s.domain !== filter.domain) return false;
    if (filter.os && osFilterGroup(s) !== filter.os) return false;
    if (filter.state === "maintenance" && !s.maintenance) return false;
    if (filter.state === "online" && (s.maintenance || s.live_state !== "online")) return false;
    if (filter.state === "offline" && (s.maintenance || s.live_state !== "offline")) return false;
    return true;
  });
}

const versionOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareVersions(a, b) {
  const parse = (version) => version.match(/^(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return versionOrder.compare(a, b);
  const core = versionOrder.compare(left[1], right[1]);
  if (core) return core;
  if (!left[2] || !right[2]) return left[2] ? -1 : right[2] ? 1 : 0;
  const l = left[2].split(".");
  const r = right[2].split(".");
  for (let i = 0; i < Math.min(l.length, r.length); i++) {
    const ln = /^\d+$/.test(l[i]);
    const rn = /^\d+$/.test(r[i]);
    if (ln !== rn) return ln ? -1 : 1;
    const result = ln ? versionOrder.compare(l[i], r[i]) : l[i].localeCompare(r[i]);
    if (result) return result;
  }
  return l.length - r.length;
}

export function sortSystems(systems, sort) {
  const mult = sort.dir === "asc" ? 1 : -1;
  return systems.slice().sort((a, b) => {
    let av, bv;
    switch (sort.key) {
      case "agent":
        av = a.agent_version?.trim() || "";
        bv = b.agent_version?.trim() || "";
        if (av.toLowerCase() === "unknown") av = "";
        if (bv.toLowerCase() === "unknown") bv = "";
        if (!av || !bv) return av ? -1 : bv ? 1 : 0;
        return mult * compareVersions(av, bv);
      case "ip":
        av = a.ip_addresses?.[0] || "";
        bv = b.ip_addresses?.[0] || "";
        break;
      case "mac":
        av = a.mac_addresses?.[0] || "";
        bv = b.mac_addresses?.[0] || "";
        break;
      case "user":
        av = a.console_user || "";
        bv = b.console_user || "";
        break;
      case "os":
        av = a.os_name || "";
        bv = b.os_name || "";
        break;
      case "cpu":
        av = a.cpu_model || "";
        bv = b.cpu_model || "";
        break;
      case "ram":
        av = a.ram_bytes || 0;
        bv = b.ram_bytes || 0;
        break;
      case "disk_free":
        av = a.system_drive_total ? a.system_drive_free / a.system_drive_total : 0;
        bv = b.system_drive_total ? b.system_drive_free / b.system_drive_total : 0;
        break;
      case "last_seen":
        av = a.last_seen ? Date.parse(a.last_seen) : 0;
        bv = b.last_seen ? Date.parse(b.last_seen) : 0;
        break;
      default:
        av = a.computer_name || "";
        bv = b.computer_name || "";
    }
    return mult * (typeof av === "string" ? av.localeCompare(bv) : av - bv);
  });
}
