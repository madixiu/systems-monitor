import { useEffect, useRef } from "react";
import { X, Check } from "lucide-react";
import { THEME_GROUPS, FONTS } from "../lib/appearance";

export default function AppearanceModal({ open, onClose, theme, setTheme, font, setFont }) {
  const closeRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: "rgba(0, 0, 0, 0.5)" }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="appearance-title"
        className="w-full max-w-3xl max-h-[85vh] flex flex-col rounded-xl border shadow-2xl"
        style={{ background: "var(--bg-panel)", borderColor: "var(--border-bright)", color: "var(--fg)" }}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b" style={{ borderColor: "var(--border)" }}>
          <h2 id="appearance-title" className="text-base font-bold">Appearance</h2>
          <button
            ref={closeRef}
            onClick={onClose}
            aria-label="Close"
            className="p-1 rounded hover:opacity-70 cursor-pointer"
            style={{ color: "var(--fg-dim)" }}
          >
            <X size={18} />
          </button>
        </div>

        <div className="overflow-y-auto px-5 py-4 space-y-6">
          <section>
            <h3 className="text-xs uppercase tracking-wider mb-3" style={{ color: "var(--fg-dim)" }}>Font</h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {FONTS.map((f) => {
                const active = font === f.value;
                return (
                  <button
                    key={f.value}
                    onClick={() => setFont(f.value)}
                    aria-pressed={active}
                    className="text-left p-3 rounded-lg border cursor-pointer hover:opacity-90"
                    style={{
                      borderColor: active ? "var(--green)" : "var(--border)",
                      background: "var(--bg-row)",
                      color: "var(--fg)",
                    }}
                  >
                    <div className="text-2xl" style={{ fontFamily: f.stack }}>Aa 123</div>
                    <div className="mt-2 text-sm font-semibold flex items-center gap-1">
                      {f.label}
                      {active && <Check size={14} style={{ color: "var(--green)" }} />}
                    </div>
                    <div className="text-xs" style={{ color: "var(--fg-dim)" }}>{f.hint}</div>
                  </button>
                );
              })}
            </div>
          </section>

          {THEME_GROUPS.map((group) => (
            <section key={group.label}>
              <h3 className="text-xs uppercase tracking-wider mb-3" style={{ color: "var(--fg-dim)" }}>
                {group.label}
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {group.themes.map(([value, name]) => {
                  const active = theme === value;
                  return (
                    // data-theme on the card makes its CSS variables apply to the preview
                    <button
                      key={value}
                      data-theme={value}
                      onClick={() => setTheme(value)}
                      aria-pressed={active}
                      className="text-left p-2 rounded-lg border cursor-pointer hover:opacity-90"
                      style={{
                        borderColor: active ? "var(--green)" : "var(--border)",
                        background: "var(--bg)",
                        color: "var(--fg)",
                        fontFamily: "inherit",
                      }}
                    >
                      <div className="flex gap-1 h-6 rounded overflow-hidden border" style={{ borderColor: "var(--border)" }}>
                        <span className="flex-1" style={{ background: "var(--bg-panel)" }} />
                        <span className="flex-1" style={{ background: "var(--green)" }} />
                        <span className="flex-1" style={{ background: "var(--amber)" }} />
                        <span className="flex-1" style={{ background: "var(--red)" }} />
                        <span className="flex-1" style={{ background: "var(--cyan)" }} />
                      </div>
                      <div className="mt-2 px-1 text-xs flex items-center justify-between gap-1">
                        <span className="truncate">{name}</span>
                        {active && <Check size={14} style={{ color: "var(--green)" }} />}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
