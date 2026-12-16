const virtualPrinterNames = /^(?:rustdesk\s+(?:virtual\s+)?printer|anydesk\s+(?:virtual\s+)?printer|microsoft print to pdf|microsoft xps document writer|adobe pdf|pdfcreator|cutepdf writer|foxit(?:\s|$|\()|dopdf|print\s+to\s+evernote|dorsandesk\s+printer|onenote|nitro\s+pdf\s+creator)(?:\s|$|\()/i;
const virtualImagingNames = /^(?:(?:rustdesk|anydesk)\s+(?:virtual\s+)?scanner|virtual\s+scanner)(?:\s|$|\()/i;
const remoteDesktopDrivers = /^(?:rustdesk|anydesk)(?:\s|$)/i;

export function isVirtualPeripheral(item, kind) {
  const name = typeof item?.name === "string" ? item.name.trim().split("\\").pop().trim() : "";
  if (kind === "printer") {
    const driver = typeof item?.driver === "string" ? item.driver.trim() : "";
    return virtualPrinterNames.test(name) || remoteDesktopDrivers.test(driver);
  }
  return kind === "imaging" && virtualImagingNames.test(name);
}

export function normalizePrinterName(name) {
  return typeof name === "string" ? name.replace(/\([^()]*\)/g, " ").replace(/\s+/g, " ").trim() : "";
}

function visibleCandidates(peripherals, kind) {
  const items = kind === "printer" ? peripherals?.printers : peripherals?.devices;
  if (!Array.isArray(items)) return null;
  return items.filter((item) =>
    (kind === "printer" || item?.kind === kind) && !isVirtualPeripheral(item, kind)
  );
}

function printerKey(printer) {
  if (!printer || typeof printer.name !== "string" || !printer.name.trim()) return null;
  const normalize = (value) => typeof value === "string" ? value.trim().toLowerCase() : "";
  const port = normalize(printer.port);
  const server = normalize(printer.server);
  const network = printer.network === true ? "network" : "local-or-unknown";
  if (port) {
    const name = normalize(normalizePrinterName(printer.name));
    return name ? JSON.stringify([name, port, server, network]) : null;
  }
  return JSON.stringify([normalize(printer.name), port, server, network, normalize(printer.driver)]);
}

export function visiblePeripherals(peripherals, kind) {
  const items = visibleCandidates(peripherals, kind);
  if (kind !== "printer" || items === null) return items;
  const seen = new Set();
  return items.filter((printer) => {
    const key = printerKey(printer);
    if (key === null) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function matchesVisiblePeripheral(peripherals, kind, name) {
  const kinds = kind ? [kind] : ["printer", "monitor", "imaging"];
  const prefix = name.trim().toLowerCase();
  return kinds.some((itemKind) => visibleCandidates(peripherals, itemKind)?.some((item) =>
    typeof item?.name === "string" && item.name.trim() &&
    (!prefix || item.name.toLowerCase().startsWith(prefix))
  ));
}
