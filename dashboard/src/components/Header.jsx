import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot, CalendarDays, FileText, Menu, Monitor, Palette, Power,
  Printer, Rocket, ScanLine, Users,
} from "lucide-react";
import PakLogo from "./PakLogo";
import AppearanceModal from "./AppearanceModal";

const btnBase = "text-xs px-2 py-2 border hover:opacity-80 cursor-pointer flex items-center gap-1.5 whitespace-nowrap";

function ToolButton({ icon: Icon, label, active = false, onClick, title, ariaLabel }) {
  return (
    <button
      onClick={onClick}
      title={title || label}
      aria-label={ariaLabel || label}
      aria-pressed={active}
      className={btnBase}
      style={{
        borderColor: active ? "var(--green)" : "var(--border-bright)",
        color: active ? "var(--green)" : "var(--fg-dim)",
      }}
    >
      <Icon size={14} aria-hidden="true" />
      {label}
    </button>
  );
}

export default function Header({
  stats,
  connected,
  calendar,
  setCalendar,
  theme,
  setTheme,
  font,
  setFont,
  onLogout,
  onShowAgents,
  onShowUsers,
  onShowReleases,
  role,
  view,
  onViewChange,
}) {
  const [clock, setClock] = useState(new Date());
  const [showAppearance, setShowAppearance] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const moreRef = useRef(null);
  const closeAppearance = useCallback(() => setShowAppearance(false), []);

  useEffect(() => {
    const t = setInterval(() => setClock(new Date()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!showMore) return;
    const onDown = (e) => {
      if (moreRef.current && !moreRef.current.contains(e.target)) setShowMore(false);
    };
    const onKey = (e) => e.key === "Escape" && setShowMore(false);
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [showMore]);

  const pad = (n) => String(n).padStart(2, "0");
  const timeStr = `${pad(clock.getHours())}:${pad(clock.getMinutes())}:${pad(clock.getSeconds())}`;

  const total = stats.online + stats.offline;
  const online = stats.online;

  const toggleView = (name) => onViewChange(view === name ? "systems" : name);

  const moreItems = [
    ...(role === "admin"
      ? [
          { icon: Users, label: "Users", onClick: onShowUsers },
          { icon: Rocket, label: "Releases", onClick: onShowReleases },
        ]
      : []),
    { icon: Bot, label: "Agents", onClick: onShowAgents },
    {
      icon: CalendarDays,
      label: `Calendar: ${calendar === "gregorian" ? "Gregorian" : "Jalali"}`,
      onClick: () => setCalendar(calendar === "gregorian" ? "jalali" : "gregorian"),
    },
  ];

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

      <div className="flex items-center gap-2 flex-wrap">
        <ToolButton
          icon={FileText}
          label="REPORTS"
          active={view === "reports"}
          onClick={() => toggleView("reports")}
          ariaLabel={view === "reports" ? "Show systems" : "Show reports"}
        />
        <ToolButton
          icon={Monitor}
          label="MONITORS"
          active={view === "monitors"}
          onClick={() => toggleView("monitors")}
          ariaLabel={view === "monitors" ? "Show systems" : "Show monitors"}
        />
        <ToolButton
          icon={Printer}
          label="PRINTERS"
          active={view === "printers"}
          onClick={() => toggleView("printers")}
          ariaLabel={view === "printers" ? "Show systems" : "Show printers"}
        />
        <ToolButton
          icon={ScanLine}
          label="SCANNERS"
          active={view === "scanners"}
          onClick={() => toggleView("scanners")}
          ariaLabel={view === "scanners" ? "Show systems" : "Show scanners"}
        />
        <ToolButton
          icon={Palette}
          label="APPEARANCE"
          onClick={() => setShowAppearance(true)}
          title="Themes and fonts"
        />

        <div className="relative" ref={moreRef}>
          <button
            onClick={() => setShowMore((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={showMore}
            className={btnBase}
            style={{ borderColor: "var(--border-bright)", color: "var(--fg-dim)" }}
          >
            <Menu size={14} aria-hidden="true" />
            MORE
          </button>
          {showMore && (
            <div
              role="menu"
              className="absolute right-0 mt-1 z-40 min-w-52 border rounded-md shadow-xl py-1"
              style={{ background: "var(--bg-panel)", borderColor: "var(--border-bright)" }}
            >
              {moreItems.map(({ icon: Icon, label, onClick }) => (
                <button
                  key={label}
                  role="menuitem"
                  onClick={() => {
                    setShowMore(false);
                    onClick();
                  }}
                  className="w-full text-left text-xs px-3 py-2 flex items-center gap-2 hover:opacity-70 cursor-pointer"
                  style={{ color: "var(--fg)" }}
                >
                  <Icon size={14} aria-hidden="true" style={{ color: "var(--fg-dim)" }} />
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <AppearanceModal
          open={showAppearance}
          onClose={closeAppearance}
          theme={theme}
          setTheme={setTheme}
          font={font}
          setFont={setFont}
        />

        <button
          onClick={onLogout}
          className="text-xs px-2 py-2 border hover:opacity-80 cursor-pointer flex items-center gap-1.5"
          style={{ borderColor: "var(--border-bright)", color: "var(--fg-mute)" }}
          title="Logout"
          aria-label="Logout"
        >
          <Power size={14} aria-hidden="true" />
          LOGOUT
        </button>
      </div>
    </div>
  );
}
