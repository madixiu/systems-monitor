import { Fragment, useState } from "react";
import { userSessionStatus } from "../lib/format";
import { normalizePrinterName, visiblePeripherals } from "../lib/peripherals";

export { normalizePrinterName } from "../lib/peripherals";

const inventoryTypes = {
  monitor: { title: "MONITORS", singular: "monitor", plural: "monitors" },
  printer: { title: "PRINTERS", singular: "printer", plural: "printers" },
  imaging: { title: "SCANNERS / IMAGING", singular: "imaging device", plural: "imaging devices" },
};

function getItems(system, kind) {
  return visiblePeripherals(system.peripherals, kind);
}

export function printerConnection(printer, system) {
  const name = typeof printer.name === "string" ? printer.name.trim() : "";
  const port = typeof printer.port === "string" ? printer.port.trim() : "";
  const server = typeof printer.server === "string" ? printer.server.trim().replace(/^\\+/, "").toLowerCase() : "";
  const hostnames = [system.computer_name, system.fqdn].filter(Boolean).map((value) => value.toLowerCase().split(".")[0]);
  if (printer.network === true || /^\\\\/.test(name) || /^\\\\/.test(port) ||
      (server && hostnames.length > 0 && !hostnames.includes(server.split(".")[0]))) return "SHARED NETWORK";

  const embeddedPorts = [...name.matchAll(/\(\s*([^(),]+)\s*(?:,|\))/g)].map((match) => match[1].trim());
  const ports = port ? [port] : embeddedPorts;
  for (const reportedPort of ports) {
    if (/^usb\d+$/i.test(reportedPort)) return "USB";
    if (/^(wsd[-:]|ip_|tcp(?:ip)?[_:-]|https?:\/\/|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$)/i.test(reportedPort)) return "NETWORK";
  }
  return "UNKNOWN";
}

export function sortByPeripheralCount(systems, direction, kind) {
  if (!direction) return systems;
  return systems.slice().sort((a, b) => {
    const aItems = getItems(a, kind);
    const bItems = getItems(b, kind);
    if (aItems === null) return bItems === null ? 0 : 1;
    if (bItems === null) return -1;
    return (aItems.length - bItems.length) * (direction === "asc" ? 1 : -1);
  });
}

export function sortByMonitorCount(systems, direction) {
  return sortByPeripheralCount(systems, direction, "monitor");
}

export default function MonitorsPage({ systems, onSelect, kind = "monitor" }) {
  const [sortDirection, setSortDirection] = useState(null);
  const sortedSystems = sortByPeripheralCount(systems, sortDirection, kind);
  const type = inventoryTypes[kind];

  return (
    <div className="h-full overflow-auto p-4">
      <div className="mb-4 text-sm font-bold glow">{type.title} BY SYSTEM</div>
      <p className="mb-4 text-xs" style={{ color: "var(--fg-mute)" }}>
        Inventory is from the last full report, not a live scan. The user is the last console user seen, not an assigned owner.
        {kind === "imaging" && " Imaging devices can include cameras; network scanners may not be discovered."}
        {kind === "printer" && " Connection badges describe the reported queue, not physical availability."}
      </p>
      {systems.length === 0 ? (
        <div className="text-xs" style={{ color: "var(--fg-mute)" }}>No systems match the current filters.</div>
      ) : (
        <div className="overflow-x-auto border" style={{ borderColor: "var(--border)" }}>
          <table className="w-full text-left text-xs">
            <thead style={{ color: "var(--fg-dim)", background: "var(--bg-panel)" }}>
              <tr>
                <th className="p-3">SYSTEM</th>
                <th className="p-3">LAST CONSOLE USER</th>
                <th className="p-3" aria-sort={sortDirection === "asc" ? "ascending" : sortDirection === "desc" ? "descending" : "none"}>
                  <button
                    type="button"
                    onClick={() => setSortDirection((direction) => direction === "desc" ? "asc" : "desc")}
                    className="hover:underline"
                    title={`Sort by number of ${type.plural}`}
                  >
                    {type.title} {sortDirection === "asc" ? "▲" : sortDirection === "desc" ? "▼" : ""}
                  </button>
                </th>
                {kind === "printer" && <th className="p-3">CONNECTION</th>}
              </tr>
            </thead>
            <tbody>
              {sortedSystems.map((system) => {
                const items = getItems(system, kind);
                const reportedItems = kind === "printer" ? system.peripherals?.printers :
                  Array.isArray(system.peripherals?.devices) ? system.peripherals.devices.filter((device) => device?.kind === kind) : null;
                const rows = kind === "printer" && items?.length ? items : [null];
                return (
                  <Fragment key={system.agent_id}>
                  {rows.map((printer, index) => (
                  <tr key={index} className="border-t align-top" style={{ borderColor: "var(--border)" }}>
                    {index === 0 && <>
                    <td className="p-3" rowSpan={rows.length}>
                      <button
                        type="button"
                        onClick={() => onSelect(system.agent_id)}
                        className="text-left hover:underline"
                        style={{ color: "var(--green)" }}
                      >
                        {system.computer_name || system.fqdn || system.agent_id}
                      </button>
                    </td>
                    <td className="p-3" rowSpan={rows.length}>
                      {system.console_user || "Unknown"}
                      <div className="mt-1 text-[10px]" style={{ color: "var(--fg-mute)" }}>
                        {userSessionStatus(system)}
                      </div>
                    </td>
                    </>}
                    <td className="p-3">
                      {items === null ? (
                        <span style={{ color: "var(--fg-mute)" }}>Inventory unavailable</span>
                      ) : items.length === 0 ? (
                        <span style={{ color: "var(--fg-mute)" }}>{reportedItems?.length ? "None shown" : "None reported"}</span>
                      ) : kind === "printer" ? (
                        <>
                          {index === 0 && <div className="mb-2" style={{ color: "var(--fg-dim)" }}>{items.length} {items.length === 1 ? type.singular : type.plural}</div>}
                          <div>{normalizePrinterName(printer?.name) || "Unknown printer"}</div>
                          {(printer?.port || printer?.server) && (
                            <div className="mt-1 text-[10px]" style={{ color: "var(--fg-mute)" }}>
                              {[printer.server, printer.port].filter(Boolean).join(" · ")}
                            </div>
                          )}
                        </>
                      ) : (
                        <>
                          <div className="mb-2" style={{ color: "var(--fg-dim)" }}>{items.length} {items.length === 1 ? type.singular : type.plural}</div>
                          <ul className="space-y-2">
                            {items.map((monitor, index) => {
                              const details = [
                                monitor.manufacturer,
                                monitor.resolution,
                                monitor.serial ? `S/N ${monitor.serial}` : null,
                                monitor.status && monitor.status !== "OK" ? monitor.status : null,
                              ].filter(Boolean).join(" · ");
                              return (
                                <li key={monitor.device_id || index}>
                                  <div>{monitor.name || `Unknown ${type.singular}`}</div>
                                  {details && <div className="mt-1 text-[10px]" style={{ color: "var(--fg-mute)" }}>{details}</div>}
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      )}
                    </td>
                    {kind === "printer" && <td className="p-3">
                      {printer ? (
                        <span className="inline-block border px-2 py-1 text-[10px]" style={{ borderColor: "var(--border-bright)", color: "var(--fg-dim)" }}>
                          {printerConnection(printer, system)}
                        </span>
                      ) : "—"}
                    </td>}
                  </tr>
                  ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
