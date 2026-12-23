import { useEffect, useMemo, useState } from "react";
import { API_URL, listSystems, getStats, currentSession, logout as endSession } from "./api";
import { currentLiveState, osFilterGroup } from "./lib/format";
import { matchesVisiblePeripheral } from "./lib/peripherals";
import KeyGate from "./components/KeyGate";
import Header from "./components/Header";
import FilterBar from "./components/FilterBar";
import HackTable from "./components/HackTable";
import SystemDrawer from "./components/SystemDrawer";
import AgentsPanel from "./components/AgentsPanel";
import UsersPanel from "./components/UsersPanel";
import ReleasesPanel from "./components/ReleasesPanel";
import ReportPage from "./components/ReportPage";
import MonitorsPage from "./components/MonitorsPage";

const LS_THEME = "pak-monitor-theme";
const LS_CAL = "pak-monitor-calendar";

export default function App() {
  const [user, setUser] = useState(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const apiKey = user ? "session" : "";
  const [theme, setTheme] = useState(
    () => localStorage.getItem(LS_THEME) || "dark",
  );
  const [calendar, setCalendar] = useState(
    () => localStorage.getItem(LS_CAL) || "gregorian",
  );

  const [systems, setSystems] = useState([]);
  const [stats, setStats] = useState({ online: 0, offline: 0, maintenance: 0 });
  const [connected, setConnected] = useState(false);
  const [selected, setSelected] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const [pendingRefresh, setPendingRefresh] = useState({});
  const [flashSet, setFlashSet] = useState({});
  const [showAgents, setShowAgents] = useState(false);
  const [showUsers, setShowUsers] = useState(false);
  const [showReleases, setShowReleases] = useState(false);
  const [view, setView] = useState("systems");
  const [inventoryRevision, setInventoryRevision] = useState(0);
  const [peripheralSearch, setPeripheralSearch] = useState({ ids: null, error: null });

  const [filter, setFilter] = useState({
    q: "",
    domain: "",
    os: "",
    state: "all",
    peripheralKind: "",
    peripheralName: "",
  });

  const [sort, setSort] = useState({ key: "computer_name", dir: "asc" });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem(LS_THEME, theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem(LS_CAL, calendar);
  }, [calendar]);

  useEffect(() => {
    localStorage.removeItem("pak-monitor-api-key");
    currentSession().then(setUser).catch(() => setUser(null)).finally(() => setCheckingSession(false));
  }, []);

  useEffect(() => {
    const expired = () => setUser(null);
    window.addEventListener("pak-session-expired", expired);
    return () => window.removeEventListener("pak-session-expired", expired);
  }, []);

  useEffect(() => {
    if (!apiKey) return;
    refreshAll();
  }, [apiKey]);

  async function refreshAll() {
    try {
      const [sys, st] = await Promise.all([
        listSystems(apiKey),
        getStats(apiKey),
      ]);
      setSystems(sys.items || []);
      setInventoryRevision((value) => value + 1);
      setStats(st);
    } catch (e) {
      console.error(e);
    }
  }

  useEffect(() => {
    if (!apiKey) return;
    let es;
    let retry;

    function connect() {
      es = new EventSource(
        `${API_URL}/api/v1/stream`,
      );
      es.onopen = () => setConnected(true);
      es.onerror = () => {
        setConnected(false);
        es.close();
        retry = setTimeout(connect, 3000);
      };
      es.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);

          if (data.kind === "ingest") {
            const s = data.system;
            setInventoryRevision((value) => value + 1);
            setSystems((cur) => {
              const idx = cur.findIndex((x) => x.agent_id === s.agent_id);
              if (idx === -1) return [...cur, s];
              const copy = cur.slice();
              copy[idx] = s;
              return copy;
            });
            setPendingRefresh((p) => {
              if (!p[s.agent_id] || s.force_refresh) return p;
              const c = { ...p };
              delete c[s.agent_id];
              return c;
            });
            setFlashSet((f) => ({ ...f, [s.agent_id]: Date.now() }));
            getStats(apiKey)
              .then(setStats)
              .catch(() => {});
          } else if (data.kind === "heartbeat") {
            const { agent_id, last_seen, console_user, console_user_logged_in, uptime_secs, last_boot, agent_version, agent_update_target, updater_version } = data;
            setSystems((cur) => {
              const idx = cur.findIndex((x) => x.agent_id === agent_id);
              if (idx === -1) return cur;
              const copy = cur.slice();
              copy[idx] = {
                ...copy[idx], last_seen,
                ...(Object.hasOwn(data, "agent_version") && { agent_version }),
                ...(Object.hasOwn(data, "agent_update_target") && { agent_update_target }),
                ...(Object.hasOwn(data, "updater_version") && { updater_version }),
                ...(Object.hasOwn(data, "console_user_logged_in") && {
                  console_user, console_user_logged_in, uptime_secs, last_boot,
                }),
              };
              return copy;
            });
          }
        } catch (_) {}
      };
    }
    connect();

    return () => {
      clearTimeout(retry);
      if (es) es.close();
    };
  }, [apiKey]);

  useEffect(() => {
    if (!apiKey || (!filter.peripheralKind && !filter.peripheralName.trim())) {
      setPeripheralSearch({ ids: null, error: null });
      return;
    }
    let active = true;
    setPeripheralSearch({ ids: null, error: null });
    const timer = setTimeout(() => {
      listSystems(apiKey, filter)
        .then((result) => {
          if (active) setPeripheralSearch({ ids: new Set(result.items.map((s) => s.agent_id)), error: null });
        })
        .catch((error) => {
          if (active) setPeripheralSearch({ ids: null, error: error.message });
        });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [apiKey, filter.peripheralKind, filter.peripheralName, inventoryRevision]);

  useEffect(() => {
    const t = setInterval(() => {
      const now = Date.now();
      setFlashSet((cur) => {
        const next = {};
        let changed = false;
        for (const k of Object.keys(cur)) {
          if (now - cur[k] < 1500) next[k] = cur[k];
          else changed = true;
        }
        return changed ? next : cur;
      });
    }, 500);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10000);
    return () => clearInterval(timer);
  }, []);

  const currentSystems = useMemo(() => systems.map((system) => ({
    ...system,
    live_state: currentLiveState(system, now),
  })), [systems, now]);

  const domains = useMemo(() => {
    const s = new Set();
    systems.forEach((x) => {
      if (x.domain) s.add(x.domain);
    });
    return Array.from(s).sort();
  }, [systems]);

  const oses = useMemo(() => {
    const s = new Set();
    systems.forEach((x) => {
      const group = osFilterGroup(x);
      if (group) s.add(group);
    });
    return Array.from(s).sort();
  }, [systems]);

  const filtered = useMemo(() => {
    const q = filter.q.trim().toLowerCase();
    return currentSystems.filter((s) => {
      if ((filter.peripheralKind || filter.peripheralName.trim()) && !peripheralSearch.ids?.has(s.agent_id)) return false;
      if ((filter.peripheralKind || filter.peripheralName.trim()) &&
          !matchesVisiblePeripheral(s.peripherals, filter.peripheralKind, filter.peripheralName)) return false;
      if (q) {
        const hay = [
          s.computer_name,
          s.fqdn,
          s.domain,
          s.console_user,
          ...(s.ip_addresses || []),
          ...(s.mac_addresses || []),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (filter.domain && s.domain !== filter.domain) return false;
      if (filter.os && osFilterGroup(s) !== filter.os) return false;
      if (filter.state !== "all") {
        if (filter.state === "maintenance" && !s.maintenance) return false;
        if (filter.state === "online") {
          if (s.maintenance) return false;
          if (s.live_state !== "online") return false;
        }
        if (filter.state === "offline") {
          if (s.maintenance) return false;
          if (s.live_state !== "offline") return false;
        }
      }
      return true;
    });
  }, [currentSystems, filter, peripheralSearch]);

  const sorted = useMemo(() => {
    const out = filtered.slice();
    const { key, dir } = sort;
    const mult = dir === "asc" ? 1 : -1;

    function stateOf(s) {
      if (!s.reported_at) return 2; // new
      if (s.maintenance) return 1;
      return s.live_state === "online" ? 0 : 3;
    }

    out.sort((a, b) => {
      let av, bv;
      switch (key) {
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
          av = a.system_drive_total
            ? a.system_drive_free / a.system_drive_total
            : 0;
          bv = b.system_drive_total
            ? b.system_drive_free / b.system_drive_total
            : 0;
          break;
        case "last_seen":
          av = a.last_seen ? Date.parse(a.last_seen) : 0;
          bv = b.last_seen ? Date.parse(b.last_seen) : 0;
          break;
        case "computer_name":
        default:
          av = a.computer_name || "";
          bv = b.computer_name || "";
      }
      if (typeof av === "string") return mult * av.localeCompare(bv);
      return mult * (av - bv);
    });

    return out;
  }, [filtered, sort]);

  const liveStats = useMemo(() => {
    let online = 0,
      offline = 0,
      maintenance = 0;
    currentSystems.forEach((s) => {
      if (s.maintenance) maintenance++;
      else if (!s.reported_at) {
        // new
      } else if (s.live_state === "online") online++;
      else offline++;
    });
    return { online, offline, maintenance, total: currentSystems.length };
  }, [currentSystems]);

  async function logout() {
    try {
      await endSession();
    } catch (error) {
      window.alert(`Logout failed: ${error.message}`);
      return;
    }
    setUser(null);
    setSystems([]);
    setStats({ online: 0, offline: 0, maintenance: 0 });
  }

  function markRefresh(agentId) {
    setPendingRefresh((p) => ({ ...p, [agentId]: true }));
    setSystems((current) => current.map((system) =>
      system.agent_id === agentId ? { ...system, force_refresh: true } : system
    ));
  }

  async function afterMutation() {
    try {
      const sys = await listSystems(apiKey);
      setSystems(sys.items || []);
      setInventoryRevision((value) => value + 1);
    } catch (e) {
      console.error(e);
    }
  }

  function afterRemoval(agentId) {
    setSystems((current) => current.filter((system) => system.agent_id !== agentId));
    setPendingRefresh((current) => {
      if (!current[agentId]) return current;
      const next = { ...current };
      delete next[agentId];
      return next;
    });
    setFlashSet((current) => {
      if (!current[agentId]) return current;
      const next = { ...current };
      delete next[agentId];
      return next;
    });
    setSelected((current) => current === agentId ? null : current);
    setInventoryRevision((value) => value + 1);
  }

  function handleSort(key) {
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "asc" ? "desc" : "asc" }
        : { key, dir: "asc" }
    );
  }

  if (checkingSession) return <div role="status">Checking session...</div>;
  if (!apiKey) return <KeyGate onSubmit={setUser} />;

  return (
    <div className="h-full flex flex-col">
      <Header
        stats={liveStats}
        connected={connected}
        calendar={calendar}
        setCalendar={setCalendar}
        theme={theme}
        setTheme={setTheme}
        onLogout={logout}
        onShowAgents={() => setShowAgents(true)}
        onShowUsers={() => setShowUsers(true)}
        onShowReleases={() => setShowReleases(true)}
        role={user.role}
        view={view}
        onViewChange={setView}
      />
      <FilterBar
        filter={filter}
        setFilter={setFilter}
        domains={domains}
        oses={oses}
      />
      {(filter.peripheralKind || filter.peripheralName.trim()) && !peripheralSearch.ids && (
        <div role="status" className="px-4 py-1 text-xs" style={{ color: "var(--fg-dim)" }}>
          {peripheralSearch.error ? `Peripheral search failed: ${peripheralSearch.error}` : "Searching peripherals..."}
        </div>
      )}
      <div className="flex-1 overflow-hidden">
        {view === "reports" ? (
          <ReportPage systems={filtered} onSelect={setSelected} />
        ) : ["monitors", "printers", "scanners"].includes(view) ? (
          <MonitorsPage
            key={view}
            kind={{ monitors: "monitor", printers: "printer", scanners: "imaging" }[view]}
            systems={sorted}
            onSelect={setSelected}
          />
        ) : (
          <HackTable
            systems={sorted}
            selected={selected}
            onSelect={setSelected}
            calendar={calendar}
            pendingRefresh={pendingRefresh}
            flashSet={flashSet}
            sort={sort}
            onSort={handleSort}
          />
        )}
      </div>
      <div
        className="px-4 py-1 text-[10px] border-t flex justify-between"
        style={{ borderColor: "var(--border)", color: "var(--fg-mute)" }}
      >
        {view === "reports" ? (
          <span>{filtered.length} / {systems.length} systems · hardware report</span>
        ) : ["monitors", "printers", "scanners"].includes(view) ? (
          <span>{filtered.length} / {systems.length} systems · {view} inventory</span>
        ) : (
          <span>
            {filtered.length} / {systems.length} systems · sort{" "}
            {sort.key} {sort.dir === "asc" ? "▲" : "▼"}
          </span>
        )}
        <span>PAK://MONITOR v0.1</span>
      </div>
      <SystemDrawer
        agentId={selected}
        system={currentSystems.find((system) => system.agent_id === selected) || null}
        apiKey={apiKey}
        role={user.role}
        onClose={() => setSelected(null)}
        calendar={calendar}
        onMutated={afterMutation}
        onForceRefresh={markRefresh}
        onRemoved={afterRemoval}
      />
      {showAgents && (
        <AgentsPanel
          apiKey={apiKey}
          role={user.role}
          calendar={calendar}
          onClose={() => setShowAgents(false)}
        />
      )}
      {showUsers && user.role === "admin" && <UsersPanel onClose={() => setShowUsers(false)} />}
      {showReleases && user.role === "admin" && <ReleasesPanel onClose={() => setShowReleases(false)} />}
    </div>
  );
}
