import { CircleCheck, CircleOff, Layers, Wrench, X } from "lucide-react";

const states = [
  { value: "all", label: "All", Icon: Layers, color: "var(--fg)" },
  { value: "online", label: "Online", Icon: CircleCheck, color: "var(--green)" },
  { value: "offline", label: "Offline", Icon: CircleOff, color: "var(--red)" },
  { value: "maintenance", label: "Maintenance", Icon: Wrench, color: "var(--amber)" },
];

export default function FilterBar({ filter, setFilter, domains, oses }) {
  function update(k, v) {
    setFilter((f) => ({ ...f, [k]: v }))
  }

  return (
    <div
      className="flex flex-wrap items-center gap-2 px-4 py-2 border-b text-xs"
      style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}
    >
      <span style={{ color: 'var(--green)' }}>&gt;</span>
      <div className="relative flex-1 min-w-48">
        <input
          type="text"
          aria-label="Search systems"
          value={filter.q}
          onChange={(e) => update('q', e.target.value)}
          placeholder="filter _  (name / ip / mac / domain / user)"
          className="w-full bg-transparent border-b outline-none py-1 pr-8 text-xs"
          style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}
        />
        <button
          type="button"
          aria-label="Clear all filters"
          title="Clear all filters"
          onClick={() => setFilter({ q: '', domain: '', os: '', state: 'all', peripheralKind: '', peripheralName: '' })}
          className="absolute inset-y-0 right-0 flex items-center px-2 cursor-pointer hover:opacity-80"
          style={{ color: 'var(--fg-dim)' }}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <select
        aria-label="Peripheral type"
        value={filter.peripheralKind}
        onChange={(e) => update('peripheralKind', e.target.value)}
        className="bg-transparent border px-2 py-1 text-xs"
        style={{ borderColor: 'var(--border)', color: 'var(--fg-dim)' }}
      >
        <option value="">peripheral: all</option>
        <option value="printer">printer</option>
        <option value="monitor">monitor</option>
        <option value="imaging">imaging</option>
      </select>

      <input
        type="text"
        aria-label="Peripheral name prefix"
        value={filter.peripheralName}
        onChange={(e) => update('peripheralName', e.target.value)}
        placeholder="device name starts with..."
        className="bg-transparent border-b outline-none py-1 text-xs"
        style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}
      />

      <select
        value={filter.domain}
        onChange={(e) => update('domain', e.target.value)}
        className="bg-transparent border px-2 py-1 text-xs"
        style={{ borderColor: 'var(--border)', color: 'var(--fg-dim)' }}
      >
        <option value="">domain: all</option>
        {domains.map((d) => (
          <option key={d} value={d} style={{ background: 'var(--bg-panel)' }}>{d}</option>
        ))}
      </select>

      <select
        aria-label="Operating system"
        value={filter.os}
        onChange={(e) => update('os', e.target.value)}
        className="bg-transparent border px-2 py-1 text-xs"
        style={{ borderColor: 'var(--border)', color: 'var(--fg-dim)' }}
      >
        <option value="">os: all</option>
        {oses.map((o) => (
          <option key={o} value={o} style={{ background: 'var(--bg-panel)' }}>{o}</option>
        ))}
      </select>

      <div
        role="group"
        aria-label="Filter by system state"
        className="flex flex-wrap items-center gap-1 border p-1"
        style={{ borderColor: 'var(--border)' }}
      >
        {states.map(({ value, label, Icon, color }) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter.state === value}
            onClick={() => update('state', value)}
            className="flex items-center gap-1 px-2 py-1 border cursor-pointer hover:opacity-80"
            style={{
              borderColor: filter.state === value ? color : 'transparent',
              background: filter.state === value ? 'var(--bg-selected)' : 'transparent',
              color: filter.state === value ? color : 'var(--fg-dim)',
            }}
          >
            <Icon size={13} aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
    </div>
  )
}
