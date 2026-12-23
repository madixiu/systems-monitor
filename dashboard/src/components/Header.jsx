import { useEffect, useState } from "react";
import { Palette } from "lucide-react";
import PakLogo from "./PakLogo";

const themes = [
  // Core
  ["dark", "Terminal Dark"],
  ["light", "Terminal Light"],

  // Light themes
  ["porcelain", "Porcelain"],
  ["sage", "Sage"],
  ["rosewater", "Rosewater"],
  ["solarized-light", "Solarized Light"],
  ["github-light", "GitHub Light"],
  ["catppuccin-latte", "Catppuccin Latte"],
  ["nord-light", "Nord Light"],
  ["gruvbox-light", "Gruvbox Light"],
  ["tokyo-night-light", "Tokyo Night Light"],
  ["rose-pine-dawn", "Rosé Pine Dawn"],
  ["everforest-light", "Everforest Light"],
  ["ayu-light", "Ayu Light"],
  ["kanagawa-lotus", "Kanagawa Lotus"],
  ["material-light", "Material Light"],
  ["one-light", "One Light"],
  ["dracula-light", "Dracula Light"],
  ["alucard", "Alucard"],

  // Dark themes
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
  onShowUsers,
  onShowReleases,
  role,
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
        {role === "admin" && (
          <>
            <button onClick={onShowUsers} className="text-xs px-2 py-3 border hover:opacity-80"
              style={{ borderColor: "var(--border-bright)", color: "var(--fg-dim)" }}>
              USERS
            </button>
            <button onClick={onShowReleases} className="text-xs px-2 py-3 border hover:opacity-80"
              style={{ borderColor: "var(--border-bright)", color: "var(--fg-dim)" }}>
              RELEASES
            </button>
          </>
        )}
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
          onClick={() => onViewChange(view === "monitors" ? "systems" : "monitors")}
          className="text-xs px-2 py-3 border hover:opacity-80 cursor-pointer"
          style={{
            borderColor: view === "monitors" ? "var(--green)" : "var(--border-bright)",
            color: view === "monitors" ? "var(--green)" : "var(--fg-dim)",
          }}
          aria-label={view === "monitors" ? "Show systems" : "Show monitors"}
        >
          {view === "monitors" ? "SYSTEMS" : "MONITORS"}
        </button>
        {["printers", "scanners"].map((item) => (
          <button
            key={item}
            onClick={() => onViewChange(view === item ? "systems" : item)}
            className="text-xs px-2 py-3 border hover:opacity-80 cursor-pointer"
            style={{
              borderColor: view === item ? "var(--green)" : "var(--border-bright)",
              color: view === item ? "var(--green)" : "var(--fg-dim)",
            }}
            aria-label={view === item ? "Show systems" : `Show ${item}`}
          >
            {view === item ? "SYSTEMS" : item.toUpperCase()}
          </button>
        ))}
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
            <optgroup label="Core">
              {themes.slice(0, 2).map(([value, name]) => (
                <option key={value} value={value}>{name}</option>
              ))}
            </optgroup>
            <optgroup label="Light">
              {themes.slice(2, 18).map(([value, name]) => (
                <option key={value} value={value}>{name}</option>
              ))}
            </optgroup>
            <optgroup label="Dark">
              {themes.slice(18).map(([value, name]) => (
                <option key={value} value={value}>{name}</option>
              ))}
            </optgroup>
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