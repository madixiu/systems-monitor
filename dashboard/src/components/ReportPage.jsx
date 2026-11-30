import { fmtBytes } from "../lib/format";

const MAX_ROWS = 5;

export default function ReportPage({ systems, onSelect }) {
  const cpuModels = groupByModel(systems, "cpu_model");
  const gpuModels = groupByModel(systems, "gpu_model");
  const duplicateMacs = findDuplicateMacs(systems);
  const cpuLeaders = systems
    .filter((system) => Number.isFinite(system.cpu_cores) && system.cpu_cores > 0)
    .slice()
    .sort((a, b) => b.cpu_cores - a.cpu_cores || nameOf(a).localeCompare(nameOf(b)))
    .slice(0, MAX_ROWS);
  const highestRam = systems
    .filter((system) => Number.isFinite(system.ram_bytes) && system.ram_bytes > 0)
    .slice()
    .sort((a, b) => b.ram_bytes - a.ram_bytes || nameOf(a).localeCompare(nameOf(b)));
  const storage = systems
    .map((system) => ({ system, capacity: storageCapacity(system), free: storageFree(system) }))
    .filter((entry) => entry.capacity > 0)
    .sort((a, b) => b.capacity - a.capacity || nameOf(a.system).localeCompare(nameOf(b.system)));
  const mostFree = systems
    .map((system) => ({ system, free: storageFree(system) }))
    .filter((entry) => entry.free != null)
    .slice()
    .sort((a, b) => b.free - a.free || nameOf(a.system).localeCompare(nameOf(b.system)));
  const gpuHosts = systems.filter((system) => modelOf(system.gpu_model)).length;
  const cpuHosts = systems.filter((system) => modelOf(system.cpu_model)).length;
  const ramHosts = systems.filter((system) => Number.isFinite(system.ram_bytes) && system.ram_bytes > 0).length;

  return (
    <div className="h-full overflow-auto p-4">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-2">
        <div>
          <div className="text-sm font-bold glow">FLEET HARDWARE REPORT</div>
          <div className="mt-1 text-[10px]" style={{ color: "var(--fg-mute)" }}>
            Rankings use reported hardware values · based on current filters
          </div>
        </div>
        <div className="text-[10px]" style={{ color: "var(--fg-dim)" }}>
          {systems.length} SYSTEMS IN REPORT
        </div>
      </div>

      <div className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-4">
        <SummaryCard label="CPU REPORTED" value={`${cpuHosts} / ${systems.length}`} />
        <SummaryCard label="GPU REPORTED" value={`${gpuHosts} / ${systems.length}`} />
        <SummaryCard label="RAM REPORTED" value={`${ramHosts} / ${systems.length}`} />
        <SummaryCard label="DISK CAPACITY" value={`${storage.length} / ${systems.length}`} />
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <ReportSection title="DUPLICATE MAC ADDRESSES" subtitle="Exact addresses, normalized across case and separators">
          <MacDuplicateList groups={duplicateMacs} onSelect={onSelect} />
        </ReportSection>

        <ReportSection title="CPU MODEL INVENTORY" subtitle="Processor models by number of systems">
          <RankList
            items={cpuModels}
            onSelect={onSelect}
            renderValue={(item) => `${item.count} ${item.count === 1 ? "system" : "systems"}`}
            empty="No CPU models reported"
          />
        </ReportSection>

        <ReportSection title="MOST CPU CORES" subtitle="Systems ranked by reported logical core count">
          <RankList
            items={cpuLeaders.map((system) => ({ system, value: system.cpu_cores }))}
            onSelect={onSelect}
            renderValue={(item) => `${item.value} cores`}
            empty="No CPU core counts reported"
          />
        </ReportSection>

        <ReportSection title="GPU INVENTORY" subtitle="Graphics models by number of systems">
          <RankList
            items={gpuModels}
            onSelect={onSelect}
            renderValue={(item) => `${item.count} ${item.count === 1 ? "system" : "systems"}`}
            empty="No GPU models reported"
          />
        </ReportSection>

        <ReportSection title="MOST RAM" subtitle="Largest installed memory">
          <RankList
            items={highestRam.slice(0, MAX_ROWS).map((system) => ({ system, value: system.ram_bytes }))}
            onSelect={onSelect}
            renderValue={(item) => reportBytes(item.value)}
            empty="No RAM values reported"
          />
        </ReportSection>

        <ReportSection title="LEAST RAM" subtitle="Smallest non-zero installed memory">
          <RankList
            items={highestRam.slice().reverse().slice(0, MAX_ROWS).map((system) => ({ system, value: system.ram_bytes }))}
            onSelect={onSelect}
            renderValue={(item) => reportBytes(item.value)}
            empty="No RAM values reported"
          />
        </ReportSection>

        <ReportSection title="LARGEST DISK CAPACITY" subtitle="Total installed physical disk capacity">
          <RankList
            items={storage.slice(0, MAX_ROWS).map((entry) => ({ system: entry.system, value: entry.capacity }))}
            onSelect={onSelect}
            renderValue={(item) => reportBytes(item.value)}
            empty="No disk capacity reported"
          />
        </ReportSection>

        <ReportSection title="MOST FREE DISK SPACE" subtitle="Available space across reported drives">
          <RankList
            items={mostFree.slice(0, MAX_ROWS).map((entry) => ({ system: entry.system, value: entry.free }))}
            onSelect={onSelect}
            renderValue={(item) => reportBytes(item.value)}
            empty="No drive free-space values reported"
          />
        </ReportSection>
      </div>
    </div>
  );
}

function groupByModel(systems, field) {
  const groups = new Map();
  for (const system of systems) {
    const model = modelOf(system[field]);
    if (!model) continue;
    const entry = groups.get(model) || { model, count: 0, systems: [] };
    entry.count += 1;
    entry.systems.push(system);
    groups.set(model, entry);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.model.localeCompare(b.model));
}

function findDuplicateMacs(systems) {
  const groups = new Map();
  for (const system of systems) {
    const addresses = new Set(
      (system.mac_addresses || [])
        .map(normalizeMacAddress)
        .filter(Boolean)
    );
    for (const address of addresses) {
      const group = groups.get(address) || new Map();
      group.set(system.agent_id, system);
      groups.set(address, group);
    }
  }
  return [...groups.entries()]
    .filter(([, hosts]) => hosts.size > 1)
    .map(([address, hosts]) => ({ address, systems: [...hosts.values()] }))
    .sort((a, b) => b.systems.length - a.systems.length || a.address.localeCompare(b.address));
}

function normalizeMacAddress(address) {
  if (typeof address !== "string") return null;
  const normalized = address.trim().replace(/[:.-]/g, "").toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(normalized)) return null;
  return normalized.match(/.{2}/g).join(":");
}

function modelOf(model) {
  return typeof model === "string" ? model.trim() : "";
}

function nameOf(system) {
  return system.computer_name || system.fqdn || system.agent_id || "Unknown system";
}

function reportBytes(bytes) {
  return bytes === 0 ? "0 GB" : fmtBytes(bytes);
}

function storageCapacity(system) {
  if (Number.isFinite(system.main_storage_size) && system.main_storage_size > 0) {
    return system.main_storage_size;
  }
  return (system.drives || []).reduce((total, drive) => total + (Number.isFinite(drive.total) ? drive.total : 0), 0);
}

function storageFree(system) {
  if (Array.isArray(system.drives) && system.drives.length > 0) {
    const drivesWithFreeSpace = system.drives.filter((drive) => Number.isFinite(drive.free));
    if (drivesWithFreeSpace.length === 0) return null;
    return drivesWithFreeSpace.reduce((total, drive) => total + drive.free, 0);
  }
  return Number.isFinite(system.system_drive_free) && system.system_drive_free >= 0
    ? system.system_drive_free
    : null;
}

function SummaryCard({ label, value }) {
  return (
    <div className="border p-3" style={{ background: "var(--bg-panel)", borderColor: "var(--border)" }}>
      <div className="text-[10px]" style={{ color: "var(--fg-mute)" }}>{label}</div>
      <div className="mt-1 text-base glow-soft">{value}</div>
    </div>
  );
}

function ReportSection({ title, subtitle, children }) {
  return (
    <section className="min-w-0 border" style={{ background: "var(--bg-panel)", borderColor: "var(--border)" }}>
      <div className="border-b px-3 py-2" style={{ borderColor: "var(--border)" }}>
        <div className="text-xs font-bold" style={{ color: "var(--fg)" }}>{title}</div>
        <div className="mt-1 text-[10px]" style={{ color: "var(--fg-mute)" }}>{subtitle}</div>
      </div>
      <div className="p-2">{children}</div>
    </section>
  );
}

function MacDuplicateList({ groups, onSelect }) {
  if (groups.length === 0) {
    return <div className="px-2 py-3 text-xs" style={{ color: "var(--fg-mute)" }}>No duplicate MAC addresses found</div>;
  }

  return (
    <div className="space-y-1">
      {groups.map((group, index) => (
        <div
          key={group.address}
          className="border-b px-2 py-2 last:border-b-0"
          style={{ borderColor: "var(--border)", background: index % 2 === 0 ? "var(--bg-row)" : "var(--bg-row-alt)" }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-xs">{group.address}</span>
            <span className="text-[10px]" style={{ color: "var(--amber)" }}>
              {group.systems.length} systems
            </span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
            {group.systems.map((system) => (
              <button
                key={system.agent_id}
                type="button"
                onClick={() => onSelect(system.agent_id)}
                className="text-[10px] hover:underline"
                style={{ color: "var(--fg-dim)" }}
                title={`Open ${nameOf(system)}`}
              >
                {nameOf(system)}
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function RankList({ items, onSelect, renderValue, empty }) {
  if (items.length === 0) {
    return <div className="px-2 py-3 text-xs" style={{ color: "var(--fg-mute)" }}>{empty}</div>;
  }

  return (
    <div className="space-y-1">
      {items.map((item, index) => {
        const label = item.model || nameOf(item.system);
        const systems = item.systems || [item.system];
        return (
          <div
            key={item.model || item.system.agent_id}
            className="flex items-center gap-2 border-b px-2 py-2 last:border-b-0"
            style={{ borderColor: "var(--border)", background: index % 2 === 0 ? "var(--bg-row)" : "var(--bg-row-alt)" }}
          >
            <span className="w-5 shrink-0 text-[10px]" style={{ color: "var(--fg-mute)" }}>{String(index + 1).padStart(2, "0")}</span>
            <div className="min-w-0 flex-1">
              {item.model ? (
                <>
                  <div className="truncate text-xs" title={label}>{label}</div>
                  <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1">
                    {systems.map((system) => (
                      <button
                        key={system.agent_id}
                        type="button"
                        onClick={() => onSelect(system.agent_id)}
                        className="text-[10px] hover:underline"
                        style={{ color: "var(--fg-dim)" }}
                        title={`Open ${nameOf(system)}`}
                      >
                        {nameOf(system)}
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => onSelect(item.system.agent_id)}
                  className="truncate text-left text-xs hover:underline"
                  style={{ color: "var(--fg-dim)" }}
                  title={`Open ${label}`}
                >
                  {label}
                </button>
              )}
            </div>
            <span className="shrink-0 text-xs" style={{ color: "var(--green)" }}>{renderValue(item)}</span>
          </div>
        );
      })}
    </div>
  );
}
