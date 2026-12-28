import { useEffect, useMemo, useState } from "react";
import { API_URL, listSystems, getStats, currentSession, exportSystemsTable, logout as endSession } from "./api";
import { applyPingResult, currentLiveState, mergeSystemSnapshot, mergeSystemSnapshots, osFilterGroup } from "./lib/format";
import { filterSystems, sortSystems, tableExportRows } from "./lib/systemsTable";
import KeyGate from "./components/KeyGate";
import { DEFAULT_THEME, DEFAULT_FONT, FONTS } from "./lib/appearance";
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
const LS_FONT = "pak-monitor-font";

export default function App() {
  const [user, setUser] = useState(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const apiKey = user ? "session" : "";
  const [theme, setTheme] = useState(
    () => localStorage.getItem(LS_THEME) || DEFAULT_THEME,
  );
  const [font, setFont] = useState(
    () => localStorage.getItem(LS_FONT) || DEFAULT_FONT,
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
  const [peripheralSearch, setPeripheralSearch] = useState({ key: null, ids: null, error: null });
  const [exporting, setExporting] = useState(false);

  const [filter, setFilter] = useState({
    q: "",
    domain: "",
    os: "",
    state: "all",
    peripheralKind: "",
    peripheralName: "",
  });

  const [sort, setSort] = useState({ key: "computer_name", dir: "asc" });
  const peripheralActive = Boolean(filter.peripheralKind || filter.peripheralName.trim());
  const peripheralKey = JSON.stringify([filter.peripheralKind, filter.peripheralName.trim(), inventoryRevision]);
  const peripheralReady = peripheralSearch.key === peripheralKey && peripheralSearch.ids !== null;

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem(LS_THEME, theme);
  }, [theme]);

  useEffect(() => {
    const valid = FONTS.some((f) => f.value === font) ? font : DEFAULT_FONT;
    document.documentElement.setAttribute("data-font", valid);
    localStorage.setItem(LS_FONT, valid);
  }, [font]);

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
      setSystems((current) => mergeSystemSnapshots(current, sys.items || []));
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
    let hasConnected = false;

    function connect() {
      es = new EventSource(
        `${API_URL}/api/v1/stream`,
      );
      es.onopen = () => {
        setConnected(true);
        if (hasConnected) refreshAll();
        hasConnected = true;
      };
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
              copy[idx] = mergeSystemSnapshot(cur[idx], s);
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
          } else if (data.kind === "ping") {
            updatePing(data.agent_id, data);
          } else if (data.kind === "heartbeat") {
            const { agent_id, last_seen, heartbeat_at, console_user, console_user_logged_in, uptime_secs, last_boot, agent_version, agent_update_target, updater_version } = data;
            setSystems((cur) => {
              const idx = cur.findIndex((x) => x.agent_id === agent_id);
              if (idx === -1) return cur;
              const copy = cur.slice();
              copy[idx] = {
                ...copy[idx], last_seen,
                ...(Object.hasOwn(data, "heartbeat_at") &&
                  (!copy[idx].heartbeat_at || Date.parse(heartbeat_at) > Date.parse(copy[idx].heartbeat_at)) && { heartbeat_at }),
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
      setPeripheralSearch({ key: null, ids: null, error: null });
      return;
    }
    let active = true;
    setPeripheralSearch({ key: peripheralKey, ids: null, error: null });
    const timer = setTimeout(() => {
      listSystems(apiKey, filter)
        .then((result) => {
          if (active) setPeripheralSearch({ key: peripheralKey, ids: new Set(result.items.map((s) => s.agent_id)), error: null });
        })
        .catch((error) => {
          if (active) setPeripheralSearch({ key: peripheralKey, ids: null, error: error.message });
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

  const filtered = useMemo(
    () => filterSystems(currentSystems, filter, peripheralSearch, peripheralReady),
    [currentSystems, filter, peripheralSearch, peripheralReady],
  );

  const sorted = useMemo(() => sortSystems(filtered, sort), [filtered, sort]);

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

  function updatePing(agentId, result) {
    setSystems((current) => current.map((system) =>
      system.agent_id === agentId ? applyPingResult(system, result) : system
    ));
    setNow(Date.now());
  }

  async function afterMutation() {
    try {
      const sys = await listSystems(apiKey);
      setSystems((current) => mergeSystemSnapshots(current, sys.items || []));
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

  async function handleExport() {
    setExporting(true);
    try {
      const file = await exportSystemsTable(tableExportRows(sorted));
      const url = URL.createObjectURL(file);
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = "systems-table.xlsx";
        link.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
    } catch (error) {
      window.alert(`Excel export failed: ${error.message}`);
    } finally {
      setExporting(false);
    }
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
        font={font}
        setFont={setFont}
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
      {view === "systems" && ["operator", "admin"].includes(user.role) && (
        <div className="px-4 py-1 border-b" style={{ borderColor: "var(--border)" }}>
          <button
            type="button"
            onClick={handleExport}
            disabled={exporting || (peripheralActive && !peripheralReady)}
            className="text-xs px-2 py-1 border hover:opacity-80 disabled:opacity-50"
            style={{ borderColor: "var(--border-bright)", color: "var(--fg-dim)" }}
          >
            {exporting ? "EXPORTING..." : "EXPORT EXCEL"}
          </button>
        </div>
      )}
      {peripheralActive && !peripheralReady && (
        <div role="status" className="px-4 py-1 text-xs" style={{ color: "var(--fg-dim)" }}>
          {peripheralSearch.key === peripheralKey && peripheralSearch.error ? `Peripheral search failed: ${peripheralSearch.error}` : "Searching peripherals..."}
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
        onPing={updatePing}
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
