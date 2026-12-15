import { useEffect, useState } from "react";
import { Palette } from "lucide-react";
import PakLogo from "./PakLogo";

const themes = [
  ["dark", "Terminal Dark"],
  ["light", "Terminal Light"],
  ["porcelain", "Porcelain"],
  ["sage", "Sage"],
  ["rosewater", "Rosewater"],
  ["dracula", "Dracula"],
  ["nord", "Nord"],
  ["gruvbox", "Gruvbox Dark"],
  ["tokyo-night", "Tokyo Night"],
  ["catppuccin-mocha", "Catppuccin Mocha"],
  ["one-dark", "One Dark"],
  ["solarized-dark", "Solarized Dark"],
  ["monokai", "Monokai"],
  ["github-dark", "GitHub Dark"],
];

export default function Header({
  stats,
  connected,
  calendar,
  setCalendar,
  theme,
  setTheme,
  onLogout,
  filter,
  setFilter,
  onShowAgents,
  view,
  onViewChange,
}) {
  const [clock, setClock] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setClock(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  const pad = (n) => String(n).padStart(2, "0");
  const timeStr = `${pad(clock.getHours())}:${pad(clock.getMinutes())}:${pad(clock.getSeconds())}`;

  const total = stats.online + stats.offline;
  const online = stats.online;

  return (
    <div
      className="flex flex-wrap items-center gap-4 px-4 py-2 border-b"
      style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
    >
      <div className="font-bold glow text-base whitespace-nowrap flex items-center gap-2">
        <PakLogo size={20} />
        PAK://MONITOR
      </div>

      <div className="text-xs" style={{ color: "var(--fg-dim)" }}>
        {timeStr}
      </div>

      <div className="h-4 w-px" style={{ background: "var(--border)" }} />

      <div className="flex items-center gap-3 text-xs">
        <span style={{ color: "var(--fg-dim)" }}>ONLINE</span>
        <span className="glow" style={{ color: "var(--green)" }}>
          {online}/{total}
        </span>
        {stats.maintenance > 0 && (
          <>
            <span style={{ color: "var(--fg-mute)" }}>·</span>
            <span style={{ color: "var(--amber)" }}>
              {stats.maintenance} maint
            </span>
          </>
        )}
      </div>

      <div className="flex items-center gap-1 text-xs ml-2">
        <span
          className={connected ? "" : "blink"}
          style={{
            display: "inline-block",
            width: 8,
            height: 8,
            borderRadius: "50%",
            background: connected ? "var(--green)" : "var(--red)",
          }}
        />
        <span style={{ color: connected ? "var(--green)" : "var(--red)" }}>
          {connected ? "streaming" : "reconnecting"}
        </span>
      </div>

      <div className="flex-1" />

      <div className="flex items-center gap-2">
        <button
          onClick={() => onViewChange(view === "reports" ? "systems" : "reports")}
          className="text-xs px-2 py-3 border hover:opacity-80 cursor-pointer"
          style={{
            borderColor: view === "reports" ? "var(--green)" : "var(--border-bright)",
            color: view === "reports" ? "var(--green)" : "var(--fg-dim)",
          }}
          aria-label={view === "reports" ? "Show systems" : "Show reports"}
        >
          {view === "reports" ? "SYSTEMS" : "REPORTS"}
        </button>
        <button
          onClick={onShowAgents}
          className="text-xs px-2 py-3 border hover:opacity-80 cursor-pointer"
          style={{
            borderColor: "var(--border-bright)",
            color: "var(--fg-dim)",
          }}
          title="Agent registry"
        >
          AGENTS
        </button>
        <button
          onClick={() =>
            setCalendar(calendar === "gregorian" ? "jalali" : "gregorian")
          }
          className="text-xs px-2 py-3 border hover:opacity-80 cursor-pointer"
          style={{
            borderColor: "var(--border-bright)",
            color: "var(--fg-dim)",
          }}
          title="Toggle calendar"
        >
          {calendar === "gregorian" ? "GREG" : "JALALI"}
        </button>
        <label
          className="flex items-center gap-2 px-2 py-2 border"
          style={{
            borderColor: "var(--border-bright)",
            color: "var(--fg-dim)",
          }}
          title="Choose theme"
        >
          <Palette size={18} aria-hidden="true" />
          <select
            aria-label="Choose theme"
            value={theme}
            onChange={(event) => setTheme(event.target.value)}
            className="text-xs cursor-pointer"
            style={{ background: "var(--bg-panel)", color: "var(--fg)" }}
          >
            {themes.map(([value, name]) => (
              <option key={value} value={value}>{name}</option>
            ))}
          </select>
        </label>
        <button
          onClick={onLogout}
          className="text-2xl px-3 py-1 border hover:opacity-80 cursor-pointer"
          style={{
            borderColor: "var(--border-bright)",
            color: "var(--fg-mute)",
          }}
          title="Logout"
        >
          ⏻
        </button>
      </div>
    </div>
  );
}
