import { diskColor, fmtDate, hasCurrentPing } from "../lib/format";
import { tableValues } from "../lib/systemsTable";
import { Activity, RefreshCw } from "lucide-react";

export default function HackTable({
  systems,
  selected,
  onSelect,
  calendar,
  pendingRefresh,
  flashSet,
  sort,
  onSort,
}) {
  if (systems.length === 0) {
    return (
      <div
        className="flex items-center justify-center h-full text-xs"
        style={{ color: "var(--fg-mute)" }}
      >
        NO RESULTS<span className="blink ml-1">_</span>
      </div>
    );
  }

  return (
    <div className="overflow-auto h-full">
      <table className="w-full border-collapse text-xs">
        <thead
          className="sticky top-0 z-10"
          style={{ background: "var(--bg-panel)" }}
        >
          <tr
            style={{
              color: "var(--fg-dim)",
              borderBottom: "1px solid var(--border)",
            }}
          >
            <Th k="computer_name" sort={sort} onSort={onSort}>
              HOSTNAME
            </Th>
            <Th k="ip" sort={sort} onSort={onSort}>
              IP
            </Th>
            <Th k="mac" sort={sort} onSort={onSort}>
              MAC
            </Th>
            <Th k="user" sort={sort} onSort={onSort}>
              USER
            </Th>
            <Th k="os" sort={sort} onSort={onSort}>
              OS
            </Th>
            <Th k="cpu" sort={sort} onSort={onSort}>
              CPU
            </Th>
            <Th k="ram" sort={sort} onSort={onSort} align="right">
              RAM
            </Th>
            <Th k="disk_free" sort={sort} onSort={onSort} align="right">
              DISK C:
            </Th>
            <Th k="last_seen" sort={sort} onSort={onSort} align="right">
              LAST SEEN
            </Th>
            <Th k="agent" sort={sort} onSort={onSort}>AGENT</Th>
            <th className="text-center px-2 py-1 font-normal w-10"></th>
          </tr>
        </thead>
        <tbody>
          {systems.map((s, i) => {
            const isSel = selected === s.agent_id;
            const isPending = pendingRefresh[s.agent_id] || s.force_refresh;
            const isFlashing = flashSet[s.agent_id];
            const value = tableValues(s);

            return (
              <tr
                key={s.agent_id}
                onClick={() => onSelect(s.agent_id)}
                className={`${isFlashing ? "row-flash" : ""} ${isPending ? "row-pending" : ""}`}
                style={{
                  background: isSel
                    ? "var(--bg-selected)"
                    : i % 2 === 0
                      ? "var(--bg-row)"
                      : "var(--bg-row-alt)",
                  borderBottom: "1px solid var(--border)",
                  cursor: "pointer",
                  transition: "background-color 0.2s ease",
                }}
                onMouseEnter={(e) => {
                  if (!isSel)
                    e.currentTarget.style.background = "var(--bg-hover)";
                }}
                onMouseLeave={(e) => {
                  if (!isSel)
                    e.currentTarget.style.background = isSel
                      ? "var(--bg-selected)"
                      : i % 2 === 0
                        ? "var(--bg-row)"
                        : "var(--bg-row-alt)";
                }}
              >
                <td
                  className="px-2 py-1 glow-soft truncate max-w-45"
                  title={s.fqdn}
                >
                  <StatusDot state={value.status} pingAt={hasCurrentPing(s) && !s.maintenance ? s.ping_checked_at : null} calendar={calendar} />
                  {s.computer_name}
                  {s.maintenance && (
                    <span
                      className="ml-2 text-[10px]"
                      style={{ color: "var(--amber)" }}
                    >
                      [MAINT]
                    </span>
                  )}
                </td>
                <td className="px-2 py-1" style={{ color: "var(--fg-dim)" }}>
                  {value.ip}
                </td>
                <td
                  className="px-2 py-1 font-mono text-[11px]"
                  style={{ color: "var(--fg-dim)" }}
                  title={value.mac}
                >
                  {value.mac}
                </td>
                <td
                  className="px-2 py-1 max-w-45"
                  style={{
                    color: value.user === "—" ? "var(--fg-mute)" : "var(--fg-dim)",
                  }}
                  title={`${value.rawUser || "No user recorded"} · ${value.session}`}
                >
                  <div className="flex items-center gap-2">
                    <SessionDot session={value.session} />
                    <span className="truncate">{value.user}</span>
                  </div>
                </td>
                <td
                  className="px-2 py-1 truncate max-w-40"
                  style={{ color: "var(--fg-dim)" }}
                  title={s.os_name}
                >
                  {s.os_name}{" "}
                  <span style={{ color: "var(--fg-mute)" }}>{s.os_build}</span>
                </td>
                <td
                  className="px-2 py-1 truncate max-w-40"
                  style={{ color: "var(--fg-dim)" }}
                  title={s.cpu_model}
                >
                  {value.cpu}
                </td>
                <td
                  className="px-2 py-1 text-right"
                  style={{ color: "var(--fg-dim)" }}
                >
                  {value.ram}
                </td>
                <td
                  className="px-2 py-1 text-right"
                  style={{ color: diskColor(value.free, value.total) }}
                >
                  {value.disk}
                </td>
                <td
                  className="px-2 py-1 text-right"
                  style={{ color: "var(--fg-dim)" }}
                  title={fmtDate(s.last_seen, calendar)}
                >
                  {value.lastSeen}
                </td>
                <td className="px-2 py-1">
                  <span className="inline-flex items-center gap-1" title={`Agent heartbeat status: ${value.heartbeat}; last heartbeat: ${fmtDate(s.heartbeat_at, calendar)}; not a full health check`}>
                    <Activity size={14} aria-hidden="true" style={{ color: value.heartbeat === "online" ? "var(--green)" : value.heartbeat === "offline" ? "var(--red)" : "var(--amber)" }} />
                    <span>{value.agent}</span>
                    <span className="sr-only">Heartbeat status: {value.heartbeat}</span>
                  </span>
                </td>
                <td className="px-2 py-1 text-center">
                  {isPending && (
                    <RefreshCw
                      size={14}
                      className="animate-spin"
                      style={{
                        color: "var(--cyan)",
                        filter: "drop-shadow(0 0 5px var(--cyan))",
                        margin: "0 auto",
                      }}
                    />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Th({ k, sort, onSort, align = "left", children }) {
  const active = sort.key === k;
  const cls =
    align === "right"
      ? "text-right"
      : align === "center"
        ? "text-center"
        : "text-left";

  return (
    <th
      className={`${cls} px-2 py-1 font-normal select-none`}
      aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
    >
      <button type="button" onClick={() => onSort(k)} style={{ color: active ? "var(--fg)" : "var(--fg-dim)", cursor: "pointer" }}>
        {children}
        {active && (
          <span className="ml-1" style={{ color: "var(--green)" }}>
            {sort.dir === "asc" ? "▲" : "▼"}
          </span>
        )}
      </button>
    </th>
  );
}

function StatusDot({ state, pingAt, calendar }) {
  const color =
    state === "online"
      ? "var(--green)"
      : state === "maintenance"
        ? "var(--amber)"
        : state === "new"
          ? "var(--fg-mute)"
          : "var(--red)";
  return (
    <span
      role="img"
      aria-label={`System status: ${state}`}
      title={`System status: ${state}${pingAt ? ` (ping checked ${fmtDate(pingAt, calendar)})` : " (agent heartbeat)"}`}
      style={{
        display: "inline-block",
        width: 8,
        height: 8,
        marginRight: 8,
        borderRadius: "50%",
        background: color,
        boxShadow: state === "online" ? "0 0 6px " + color : "none",
      }}
    />
  );
}

function SessionDot({ session }) {
  const color =
    session === "signed in"
      ? "var(--green)"
      : session === "signed out"
        ? "var(--red)"
        : "var(--fg-mute)";
  return (
    <span
      title={session}
      style={{
        display: "inline-block",
        width: 6,
        height: 6,
        borderRadius: "50%",
        background: color,
        boxShadow: session === "signed in" ? "0 0 5px " + color : "none",
        flexShrink: 0,
      }}
    />
  );
}
