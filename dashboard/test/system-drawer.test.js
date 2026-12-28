import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { applyPingResult, currentLiveState, fmtUptime, mergeSystemSnapshots, osFilterGroup, userSessionStatus } from '../src/lib/format.js'

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' })
after(() => vite.close())
const { default: SystemDrawer } = await vite.ssrLoadModule('/src/components/SystemDrawer.jsx')
const { PeripheralInventory } = await vite.ssrLoadModule('/src/components/SystemDrawer.jsx')
const { default: HackTable } = await vite.ssrLoadModule('/src/components/HackTable.jsx')
const { default: FilterBar } = await vite.ssrLoadModule('/src/components/FilterBar.jsx')
const { default: Header } = await vite.ssrLoadModule('/src/components/Header.jsx')
const { default: AppearanceModal } = await vite.ssrLoadModule('/src/components/AppearanceModal.jsx')
const { default: ReleasesPanel } = await vite.ssrLoadModule('/src/components/ReleasesPanel.jsx')
const { compatibleReleases } = await vite.ssrLoadModule('/src/components/AgentUpdates.jsx')
const { default: ReportPage } = await vite.ssrLoadModule('/src/components/ReportPage.jsx')
const { default: MonitorsPage, sortByMonitorCount, sortByPeripheralCount, normalizePrinterName, printerConnection } = await vite.ssrLoadModule('/src/components/MonitorsPage.jsx')
const { matchesVisiblePeripheral, visiblePeripherals } = await vite.ssrLoadModule('/src/lib/peripherals.js')
const { listSystems, removeSystem, pingSystem, listUpdateJobs, queueUpdate, exportSystemsTable } = await vite.ssrLoadModule('/src/api.js')
const { filterSystems, heartbeatStatus, sortSystems, tableExportRows } = await vite.ssrLoadModule('/src/lib/systemsTable.js')

function renderSystem(system) {
  return renderToStaticMarkup(createElement(SystemDrawer, {
    agentId: 'agent-1',
    system: { agent_id: 'agent-1', computer_name: 'test-host', ...system },
    apiKey: 'test-key',
    calendar: 'gregorian',
  }))
}

test('shows peripheral inventory and distinguishes unavailable from empty', () => {
  function render(peripherals) {
    return renderToStaticMarkup(createElement(PeripheralInventory, { peripherals }))
  }
  assert.match(render(null), /Inventory unavailable/)
  const partial = render({ printers: null, devices: [] })
  assert.match(partial, /Unavailable/)
  assert.match(partial, /None reported/)
  const html = render({
    printers: [{ name: 'Shared printer', network: true, server: '\\\\print-server', port: 'IP_1' }],
    devices: [
      { kind: 'monitor', name: 'Display', resolution: '2560x1440' },
      { kind: 'imaging', name: 'Scanner' },
    ],
  })
  for (const value of ['Shared printer', 'print-server', 'network', 'Display', 'Scanner', '2560x1440']) {
    assert.ok(html.includes(value))
  }
  assert.match(html, /availability is not verified/)
})

test('offers system removal with an explicit revoke warning', () => {
  const html = renderSystem({})
  assert.match(html, />REMOVE<\/button>/)
  assert.match(html, /Permanently remove this system and revoke its agent token/)
})

test('exposes peripheral type and name filters', () => {
  const html = renderToStaticMarkup(createElement(FilterBar, {
    filter: { q: '', domain: '', os: '', state: 'all', peripheralKind: 'printer', peripheralName: 'HP' },
    setFilter: () => {}, domains: [], oses: [],
  }))
  assert.match(html, /aria-label="Peripheral type"/)
  assert.match(html, /aria-label="Peripheral name prefix"/)
  assert.match(html, /value="printer" selected/)
  assert.match(html, /value="HP"/)
})

test('groups Windows editions by version and Linux distributions together', () => {
  for (const name of ['Microsoft Windows 10 Pro', 'Windows 10 Enterprise LTSC', 'Windows 10 Home']) {
    assert.equal(osFilterGroup({ os_name: name, platform: 'Windows' }), 'Windows 10')
  }
  assert.equal(osFilterGroup({ os_name: 'Windows 11 Pro' }), 'Windows 11')
  assert.equal(osFilterGroup({ os_name: 'Windows 8.1 Enterprise' }), 'Windows 8.1')
  assert.equal(osFilterGroup({ os_name: 'Microsoft Windows Server 2022 Datacenter' }), 'Windows Server 2022')
  assert.equal(osFilterGroup({ os_name: 'Windows Server 2008 R2 Standard' }), 'Windows Server 2008 R2')
  assert.equal(osFilterGroup({ os_name: 'Ubuntu 24.04 LTS', platform: 'Linux' }), 'Linux')
  assert.equal(osFilterGroup({ os_name: 'Debian GNU/Linux 12' }), 'Linux')
  assert.equal(osFilterGroup({ platform: 'Linux' }), 'Linux')
  assert.equal(osFilterGroup({ os_name: 'FreeBSD 14' }), 'FreeBSD 14')
  assert.equal(osFilterGroup({}), '')
  const systems = [
    { os_name: 'Windows 10 Pro' },
    { os_name: 'Windows 10 Enterprise LTSC' },
    { os_name: 'Windows 11 Pro' },
    { os_name: 'Ubuntu 24.04 LTS', platform: 'Linux' },
  ]
  assert.deepEqual([...new Set(systems.map(osFilterGroup))], ['Windows 10', 'Windows 11', 'Linux'])
  assert.equal(systems.filter((system) => osFilterGroup(system) === 'Windows 10').length, 2)
})

test('shows accessible state buttons and grouped OS choices', () => {
  const html = renderToStaticMarkup(createElement(FilterBar, {
    filter: { q: '', domain: '', os: 'Windows 10', state: 'online', peripheralKind: '', peripheralName: '' },
    setFilter: () => {}, domains: [], oses: ['Linux', 'Windows 10', 'Windows 11'],
  }))
  assert.match(html, /aria-label="Filter by system state"/)
  assert.match(html, /aria-pressed="true"[^>]*>.*?Online/)
  assert.equal((html.match(/aria-pressed="false"/g) || []).length, 3)
  assert.match(html, /aria-label="Operating system"/)
  assert.match(html, /value="Windows 10"[^>]* selected/)
  assert.match(html, /Linux/)
})

test('state buttons and OS selector update the active filters', () => {
  let filter = { q: '', domain: '', os: '', state: 'all', peripheralKind: '', peripheralName: '' }
  const tree = FilterBar({
    filter, setFilter: (update) => { filter = update(filter) }, domains: [], oses: ['Windows 10'],
  })
  function descendants(node) {
    if (!node || typeof node !== 'object') return []
    return [node, ...Array.from([node.props?.children].flat(Infinity)).flatMap(descendants)]
  }
  const nodes = descendants(tree)
  const online = nodes.find((node) => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.includes('Online'))
  online.props.onClick()
  assert.equal(filter.state, 'online')
  const all = nodes.find((node) => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.includes('All'))
  all.props.onClick()
  assert.equal(filter.state, 'all')
  const os = nodes.find((node) => node.props?.['aria-label'] === 'Operating system')
  os.props.onChange({ target: { value: 'Windows 10' } })
  assert.equal(filter.os, 'Windows 10')
})

test('clears all system filters and search fields', () => {
  let filter = { q: 'host', domain: 'work', os: 'Linux', state: 'offline', peripheralKind: 'printer', peripheralName: 'HP' }
  const tree = FilterBar({ filter, setFilter: (next) => { filter = next }, domains: [], oses: [] })
  const search = tree.props.children.find((child) => child?.type === 'div' && child.props.className?.includes('relative'))
  const button = search.props.children.find((child) => child?.props?.['aria-label'] === 'Clear all filters')
  const html = renderToStaticMarkup(createElement(FilterBar, { filter, setFilter: () => {}, domains: [], oses: [] }))
  assert.match(html, /aria-label="Clear all filters"[^>]*>.*?lucide-x/)
  assert.doesNotMatch(html, />CLEAR FILTERS</)
  button.props.onClick()
  assert.deepEqual(filter, { q: '', domain: '', os: '', state: 'all', peripheralKind: '', peripheralName: '' })
})

test('header opens an appearance modal and the modal lists themes and fonts', () => {
  const header = renderToStaticMarkup(createElement(Header, {
    stats: { online: 0, offline: 0, maintenance: 0 },
    theme: 'dracula', font: 'inter', calendar: 'gregorian',
  }))
  assert.match(header, /APPEARANCE/)
  const modal = renderToStaticMarkup(createElement(AppearanceModal, {
    open: true, onClose: () => {}, theme: 'dracula', setTheme: () => {}, font: 'inter', setFont: () => {},
  }))
  assert.match(modal, /role="dialog"/)
  assert.match(modal, /data-theme="aurora"/)
  assert.match(modal, /data-theme="dracula" /)
  assert.match(modal, /Terminal Dark/)
  assert.match(modal, /Tokyo Night/)
  assert.match(modal, /IBM Plex Sans/)
  assert.match(modal, /Inter/)
  assert.equal(renderToStaticMarkup(createElement(AppearanceModal, {
    open: false, onClose: () => {}, theme: 'dracula', setTheme: () => {}, font: 'inter', setFont: () => {},
  })), '')
})

test('shows monitor inventory by system and last console user', () => {
  const systems = [
    { agent_id: 'a', computer_name: 'Alpha', console_user: 'alice', peripherals: { devices: [
      { kind: 'monitor', name: 'Display A', manufacturer: 'Acme', resolution: '1920x1080', serial: '123' },
      { kind: 'monitor', name: 'Display B' },
      { kind: 'imaging', name: 'Scanner' },
    ] } },
    { agent_id: 'b', computer_name: 'Beta', peripherals: { devices: [] } },
    { agent_id: 'c', computer_name: 'Gamma', peripherals: null },
  ]
  const html = renderToStaticMarkup(createElement(MonitorsPage, { systems, onSelect: () => {} }))
  for (const value of ['Alpha', 'alice', 'Display A', 'Display B', 'Acme', '1920x1080', 'S/N 123', 'None reported', 'Inventory unavailable', 'Gamma']) {
    assert.ok(html.includes(value), value)
  }
  assert.doesNotMatch(html, /Scanner/)
  assert.match(renderToStaticMarkup(createElement(MonitorsPage, { systems: [], onSelect: () => {} })), /No systems match/)
})

test('offers monitor navigation without removing reports', () => {
  const props = { stats: { online: 0, offline: 0, maintenance: 0 }, theme: 'dark', calendar: 'gregorian' }
  const html = renderToStaticMarkup(createElement(Header, { ...props, view: 'systems' }))
  assert.match(html, /aria-label="Show monitors"/)
  assert.match(html, /aria-label="Show reports"/)
  const selected = renderToStaticMarkup(createElement(Header, { ...props, view: 'monitors' }))
  assert.match(selected, /aria-label="Show systems"/)
})

test('sorts monitor counts in both directions with unavailable inventory last', () => {
  const systems = [
    { agent_id: 'unknown', peripherals: null },
    { agent_id: 'two', peripherals: { devices: [{ kind: 'monitor' }, { kind: 'imaging' }, { kind: 'monitor' }] } },
    { agent_id: 'zero', peripherals: { devices: [{ kind: 'imaging' }] } },
    { agent_id: 'one', peripherals: { devices: [{ kind: 'monitor' }] } },
    { agent_id: 'missing', peripherals: { devices: null } },
  ]
  const ids = (items) => items.map((item) => item.agent_id)
  assert.deepEqual(ids(sortByMonitorCount(systems, 'desc')), ['two', 'one', 'zero', 'unknown', 'missing'])
  assert.deepEqual(ids(sortByMonitorCount(systems, 'asc')), ['zero', 'one', 'two', 'unknown', 'missing'])
  assert.deepEqual(ids(systems), ['unknown', 'two', 'zero', 'one', 'missing'])
  const html = renderToStaticMarkup(createElement(MonitorsPage, { systems, onSelect: () => {} }))
  assert.match(html, /aria-sort="none"/)
  assert.match(html, /Sort by number of monitors/)
  assert.match(html, /2 monitors/)
  assert.match(html, /1 monitor/)
})

test('normalizes printer names and classifies reported connection evidence', () => {
  const host = { computer_name: 'workstation', fqdn: 'workstation.example.com' }
  const wsd = 'HP LaserJet MFP M227fdw (E2C68A) (WSD-62473798-d21c-4a1a-b64d-3b709280b6c7, Microsoft IPP Class Driver)'
  const usb = 'HP Laser MFP 131 133 135-138 (USB002, HP Laser MFP 131 133 135-138)'
  const epson = 'EPSON LQ-2180 ESC/P2 (USB001, EPSON LQ-2180 ESC/P2)'
  assert.equal(normalizePrinterName(wsd), 'HP LaserJet MFP M227fdw')
  assert.equal(normalizePrinterName(usb), 'HP Laser MFP 131 133 135-138')
  assert.equal(normalizePrinterName(epson), 'EPSON LQ-2180 ESC/P2')
  assert.equal(printerConnection({ name: wsd }, host), 'NETWORK')
  assert.equal(printerConnection({ name: usb }, host), 'USB')
  assert.equal(printerConnection({ name: epson }, host), 'USB')
  assert.equal(printerConnection({ name: 'Queue', network: true, port: 'USB001' }, host), 'SHARED NETWORK')
  assert.equal(printerConnection({ name: '\\\\server\\Queue' }, host), 'SHARED NETWORK')
  assert.equal(printerConnection({ name: 'Queue', server: '\\\\server' }, host), 'SHARED NETWORK')
  assert.equal(printerConnection({ name: 'Queue', server: '\\\\workstation.example.com', shared: true, port: 'USB001' }, host), 'USB')
  assert.equal(printerConnection({ name: 'Queue', port: 'IP_192.168.1.1' }, host), 'NETWORK')
  assert.equal(printerConnection({ name: 'USB printer', shared: true }, host), 'UNKNOWN')
})

test('shows separate printer and imaging inventories with sortable counts', () => {
  const systems = [
    { agent_id: 'a', computer_name: 'Alpha', console_user: 'alice', peripherals: {
      printers: [
        { name: 'HP Laser (USB002, HP driver)', port: 'USB002' },
        { name: 'Office printer', network: true },
      ],
      devices: [{ kind: 'imaging', name: 'Scanner' }, { kind: 'monitor', name: 'Display' }],
    } },
    { agent_id: 'b', computer_name: 'Beta', peripherals: { printers: [], devices: [] } },
    { agent_id: 'c', computer_name: 'Gamma', peripherals: null },
  ]
  const printerHtml = renderToStaticMarkup(createElement(MonitorsPage, { systems, kind: 'printer', onSelect: () => {} }))
  for (const value of ['alice', '2 printers', 'HP Laser', 'Office printer', 'CONNECTION', 'USB', 'SHARED NETWORK', 'None reported', 'Inventory unavailable']) {
    assert.ok(printerHtml.includes(value), value)
  }
  assert.doesNotMatch(printerHtml, /HP driver|Scanner/)
  const imagingHtml = renderToStaticMarkup(createElement(MonitorsPage, { systems, kind: 'imaging', onSelect: () => {} }))
  assert.match(imagingHtml, /SCANNERS \/ IMAGING/)
  assert.match(imagingHtml, /Scanner/)
  assert.match(imagingHtml, /cameras/)
  assert.doesNotMatch(imagingHtml, />Display</)
  for (const kind of ['printer', 'imaging']) {
    assert.deepEqual(sortByPeripheralCount(systems, 'asc', kind).map((system) => system.agent_id), ['b', 'a', 'c'])
    assert.deepEqual(sortByPeripheralCount(systems, 'desc', kind).map((system) => system.agent_id), ['a', 'b', 'c'])
  }
  const header = renderToStaticMarkup(createElement(Header, {
    stats: { online: 0, offline: 0, maintenance: 0 }, theme: 'dark', calendar: 'gregorian', view: 'systems',
  }))
  assert.match(header, /aria-label="Show printers"/)
  assert.match(header, /aria-label="Show scanners"/)
})

test('hides known virtual printers and scanners in lists, drawer, counts and filters', () => {
  const peripherals = {
    printers: [
      { name: 'RustDesk Printer' },
      { name: '\\\\server\\AnyDesk Printer (redirected 2)' },
      { name: 'Microsoft Print to PDF' },
      { name: 'Remote queue', driver: 'RustDesk Printer' },
      { name: 'HP Laser MFP', port: 'USB002' },
    ],
    devices: [
      { kind: 'imaging', name: 'AnyDesk Scanner' },
      { kind: 'imaging', name: 'Virtual Scanner' },
      { kind: 'imaging', name: 'HP Scanner' },
      { kind: 'monitor', name: 'RustDesk Monitor' },
    ],
  }
  const systems = [
    { agent_id: 'a', computer_name: 'Alpha', peripherals },
    { agent_id: 'b', computer_name: 'Beta', peripherals: { printers: [{ name: 'RustDesk Printer' }], devices: [] } },
    { agent_id: 'c', computer_name: 'Gamma', peripherals: null },
  ]
  const render = (kind) => renderToStaticMarkup(createElement(MonitorsPage, { systems, kind, onSelect: () => {} }))
  const printerHtml = render('printer')
  assert.match(printerHtml, /HP Laser MFP/)
  assert.match(printerHtml, /1 printer/)
  assert.match(printerHtml, /None shown/)
  assert.match(printerHtml, /Inventory unavailable/)
  assert.doesNotMatch(printerHtml, /RustDesk|AnyDesk|Print to PDF|Remote queue/)
  const scannerHtml = render('imaging')
  assert.match(scannerHtml, /HP Scanner/)
  assert.match(scannerHtml, /1 imaging device/)
  assert.doesNotMatch(scannerHtml, /AnyDesk Scanner|Virtual Scanner/)
  assert.match(render('monitor'), /RustDesk Monitor/)
  const drawer = renderToStaticMarkup(createElement(PeripheralInventory, { peripherals }))
  assert.match(drawer, /HP Laser MFP/)
  assert.match(drawer, /HP Scanner/)
  assert.doesNotMatch(drawer, /RustDesk Printer|AnyDesk|Print to PDF|Remote queue|Virtual Scanner/)
  assert.deepEqual(sortByPeripheralCount(systems, 'asc', 'printer').map((system) => system.agent_id), ['b', 'a', 'c'])
  assert.equal(matchesVisiblePeripheral(peripherals, 'printer', 'RustDesk'), false)
  assert.equal(matchesVisiblePeripheral(peripherals, '', 'AnyDesk'), false)
  assert.equal(matchesVisiblePeripheral(peripherals, 'imaging', 'hp'), true)
  assert.equal(matchesVisiblePeripheral(peripherals, 'monitor', 'RustDesk'), true)
})

test('deduplicates equivalent printer queues without merging distinct ports or servers', () => {
  const printers = [
    { name: 'HP Laser (Copy 1)', port: ' USB002 ', server: '\\\\host', driver: 'HP Driver' },
    { name: 'hp laser (Copy 2)', port: 'usb002', server: '\\\\HOST', driver: 'Another driver' },
    { name: 'HP Laser', port: 'USB003', server: '\\\\host' },
    { name: 'HP Laser', port: 'USB002', server: '\\\\other' },
    { name: 'Office printer', driver: 'Driver' },
    { name: 'office printer', driver: 'driver' },
    { name: 'Office printer', driver: 'Different driver' },
    { name: 'RustDesk Printer', port: 'USB002' },
  ]
  const peripherals = { printers, devices: [] }
  const visible = visiblePeripherals(peripherals, 'printer')
  assert.equal(visible.length, 5)
  assert.equal(printers.length, 8)
  assert.equal(matchesVisiblePeripheral(peripherals, 'printer', 'hp laser (copy 2)'), true)
  const systems = [
    { agent_id: 'a', computer_name: 'Alpha', peripherals },
    { agent_id: 'b', computer_name: 'Beta', peripherals: { printers: [printers[0], printers[1]] } },
  ]
  assert.deepEqual(sortByPeripheralCount(systems, 'asc', 'printer').map((system) => system.agent_id), ['b', 'a'])
  const html = renderToStaticMarkup(createElement(MonitorsPage, { systems, kind: 'printer', onSelect: () => {} }))
  assert.match(html, /5 printers/)
  assert.match(html, /1 printer/)
  assert.match(html, /USB003/)
  assert.match(html, /\\\\other/)
  const drawer = renderToStaticMarkup(createElement(PeripheralInventory, { peripherals }))
  assert.doesNotMatch(drawer, /Copy 2/)
  assert.match(drawer, /USB003/)
})

test('reports CPU and GPU inventories and ranks RAM and storage values', () => {
  const gib = 1024 ** 3
  const systems = [
    {
      agent_id: 'alpha', computer_name: 'alpha',
      cpu_model: 'Ryzen', cpu_cores: 8, gpu_model: 'NVIDIA',
      ram_bytes: 32 * gib, main_storage_size: 3 * 1024 ** 4,
      drives: [{ total: 3 * 1024 ** 4, free: 500 * gib }],
    },
    {
      agent_id: 'beta', computer_name: 'beta',
      cpu_model: 'Ryzen', cpu_cores: 16, gpu_model: null,
      ram_bytes: 8 * gib, main_storage_size: 1024 ** 4,
      drives: [{ total: 1024 ** 4, free: 100 * gib }],
    },
    {
      agent_id: 'gamma', computer_name: 'gamma',
      cpu_model: 'Intel', cpu_cores: 4, gpu_model: 'NVIDIA',
      ram_bytes: 64 * gib, drives: [{ total: 2 * 1024 ** 4, free: 0 }],
    },
    { agent_id: 'missing', computer_name: 'missing', ram_bytes: 0 },
  ]
  const html = renderToStaticMarkup(createElement(ReportPage, { systems, onSelect: () => {} }))
  const cpuSection = html.slice(html.indexOf('MOST CPU CORES'), html.indexOf('GPU INVENTORY'))
  const leastRamSection = html.slice(html.indexOf('LEAST RAM'), html.indexOf('LARGEST DISK CAPACITY'))
  const diskSection = html.slice(html.indexOf('LARGEST DISK CAPACITY'), html.indexOf('MOST FREE DISK SPACE'))
  const freeSection = html.slice(html.indexOf('MOST FREE DISK SPACE'))

  assert.match(html, /Ryzen/)
  assert.match(html, /2 systems/)
  assert.match(html, /NVIDIA/)
  assert.ok(cpuSection.indexOf('beta') < cpuSection.indexOf('alpha'))
  assert.ok(leastRamSection.indexOf('beta') < leastRamSection.indexOf('alpha'))
  assert.ok(diskSection.indexOf('alpha') < diskSection.indexOf('gamma'))
  assert.match(freeSection, /0 GB/)
  assert.doesNotMatch(leastRamSection, /missing/)
})

test('finds exact duplicate MACs across systems after normalizing separators and case', () => {
  const systems = [
    {
      agent_id: 'alpha', computer_name: 'alpha',
      mac_addresses: ['AA-BB-CC-DD-EE-FF', 'aa:bb:cc:dd:ee:ff'],
    },
    { agent_id: 'beta', computer_name: 'beta', mac_addresses: ['aabb.ccdd.eeff'] },
    { agent_id: 'near', computer_name: 'near', mac_addresses: ['aa:bb:cc:dd:ee:f0'] },
  ]
  const html = renderToStaticMarkup(createElement(ReportPage, { systems, onSelect: () => {} }))
  const macSection = html.slice(html.indexOf('DUPLICATE MAC ADDRESSES'), html.indexOf('CPU MODEL INVENTORY'))

  assert.match(macSection, /aa:bb:cc:dd:ee:ff/)
  assert.match(macSection, /2 systems/)
  assert.match(macSection, /alpha/)
  assert.match(macSection, /beta/)
  assert.doesNotMatch(macSection, /near/)
})

test('removes a system using the authenticated DELETE endpoint', async () => {
  const originalFetch = globalThis.fetch
  let request
  globalThis.fetch = async (input, options) => {
    request = { input, options }
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ ok: true }) }
  }
  try {
    await removeSystem('test-key', 'agent-1')
    assert.match(request.input, /\/api\/v1\/systems\/agent-1$/)
    assert.equal(request.options.method, 'DELETE')
    assert.equal(request.options.credentials, 'same-origin')
    assert.equal(request.options.headers['X-API-Key'], undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('pings through the dedicated authenticated endpoint', async () => {
  const originalFetch = globalThis.fetch
  let request
  globalThis.fetch = async (input, options) => {
    request = { input, options }
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ reachable: true, latency: '1 ms' }) }
  }
  try {
    assert.equal((await pingSystem('test-key', 'agent-1')).reachable, true)
    assert.match(request.input, /\/systems\/agent-1\/ping$/)
    assert.equal(request.options.method, 'POST')
    assert.equal(request.options.credentials, 'same-origin')
    assert.equal(request.options.headers['X-API-Key'], undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('shows heartbeat icon independently of ping and system reports', () => {
  const now = Date.now()
  const recent = new Date(now - 1000).toISOString()
  const stale = new Date(now - 601000).toISOString()
  const render = (heartbeat, liveState) => renderToStaticMarkup(createElement(HackTable, {
    systems: [{ agent_id: 'a', computer_name: 'test', reported_at: recent, last_seen: recent,
      heartbeat_at: heartbeat, live_state: liveState, offline_threshold_secs: 600, agent_version: '0.2.0' }],
    pendingRefresh: {}, flashSet: {}, sort: {}, calendar: 'gregorian',
  }))
  const online = render(recent, 'offline')
  assert.match(online, /v0\.2\.0/)
  assert.match(online, /Agent heartbeat status: online; last heartbeat:/)
  assert.match(online, /class="lucide lucide-activity"[^>]*style="color:var\(--green\)"/)
  const offline = render(stale, 'online')
  assert.match(offline, /Agent heartbeat status: offline; last heartbeat:/)
  assert.match(offline, /class="lucide lucide-activity"[^>]*style="color:var\(--red\)"/)
  assert.match(render(null, 'online'), /class="lucide lucide-activity"[^>]*style="color:var\(--red\)"/)
  assert.equal(heartbeatStatus({ last_seen: recent, live_state: 'online', offline_threshold_secs: 600 }), 'unknown')
  assert.equal(heartbeatStatus({ heartbeat_at: recent }, now), 'unknown')
  assert.equal(heartbeatStatus({ heartbeat_at: 'invalid', offline_threshold_secs: 600 }, now), 'unknown')
  assert.equal(heartbeatStatus({ heartbeat_at: recent, offline_threshold_secs: 600 }, now), 'online')
  assert.equal(heartbeatStatus({ heartbeat_at: stale, offline_threshold_secs: 600 }, now), 'offline')
  const [merged] = mergeSystemSnapshots([{ agent_id: 'a', heartbeat_at: recent }], [{ agent_id: 'a', heartbeat_at: stale }])
  assert.equal(merged.heartbeat_at, recent)
})

test('sorts agent versions numerically and keeps unknown versions last', () => {
  const systems = [
    { computer_name: 'unknown' },
    { computer_name: 'newer', agent_version: '0.10.0' },
    { computer_name: 'older', agent_version: '0.9.0' },
  ]
  assert.deepEqual(sortSystems(systems, { key: 'agent', dir: 'asc' }).map((s) => s.computer_name), ['older', 'newer', 'unknown'])
  assert.deepEqual(sortSystems(systems, { key: 'agent', dir: 'desc' }).map((s) => s.computer_name), ['newer', 'older', 'unknown'])
  assert.deepEqual(systems.map((s) => s.computer_name), ['unknown', 'newer', 'older'])
  const prereleases = ['1.0.0', '1.0.0-rc.10', '1.0.0-rc.2', '1.0.0-2', 'unknown']
    .map((agent_version) => ({ agent_version }))
  assert.deepEqual(sortSystems(prereleases, { key: 'agent', dir: 'asc' }).map((s) => s.agent_version),
    ['1.0.0-2', '1.0.0-rc.2', '1.0.0-rc.10', '1.0.0', 'unknown'])
})

test('shows status lights beside hostnames without a status header', () => {
  const systems = [
    { agent_id: 'offline', computer_name: 'Offline host', reported_at: 'yes', live_state: 'offline' },
    { agent_id: 'new', computer_name: 'New host' },
    { agent_id: 'maintenance', computer_name: 'Maintenance host', reported_at: 'yes', maintenance: true },
    { agent_id: 'online', computer_name: 'Online host', reported_at: 'yes', live_state: 'online' },
  ]
  const html = renderToStaticMarkup(createElement(HackTable, {
    systems, pendingRefresh: {}, flashSet: {}, sort: { key: 'agent', dir: 'asc' },
    onSort: () => {}, calendar: 'gregorian',
  }))
  assert.match(html, /aria-sort="ascending"><button[^>]*>AGENT/)
  assert.doesNotMatch(html, /<th[^>]*>.*?STATUS.*?<\/th>/)
  for (const [status, color, hostname] of [
    ['offline', 'red', 'Offline host'],
    ['new', 'fg-mute', 'New host'],
    ['maintenance', 'amber', 'Maintenance host'],
    ['online', 'green', 'Online host'],
  ]) {
    assert.match(html, new RegExp(`aria-label="System status: ${status}"[^>]*background:var\\(--${color}\\)[^>]*></span>${hostname}`))
  }
  assert.deepEqual(tableExportRows(systems).map((row) => row[0]), ['offline', 'new', 'maintenance', 'online'])
})

test('exports the displayed rows in order with readable icon statuses', () => {
  const systems = [
    { computer_name: 'B', agent_version: '0.10.0', reported_at: 'yes', live_state: 'online',
      last_seen: new Date().toISOString(), heartbeat_at: new Date().toISOString(), offline_threshold_secs: 600, console_user: 'DOMAIN\\alice',
      console_user_logged_in: true, ip_addresses: ['192.0.2.1', '192.0.2.2'], mac_addresses: ['aa:bb'],
      os_name: 'Windows', os_build: '42', cpu_model: 'Test CPU @ 3GHz', ram_bytes: 1073741824,
      drives: [{ is_system: true, free: 50, total: 100 }] },
    { computer_name: 'A', maintenance: true, reported_at: 'yes' },
  ]
  const rows = tableExportRows(sortSystems(systems, { key: 'computer_name', dir: 'desc' }))
  assert.deepEqual(rows.map((row) => row[1]), ['B', 'A [MAINT]'])
  assert.deepEqual(rows[0].slice(0, 9), ['online', 'B', '192.0.2.1', 'AA:BB', 'alice (signed in)', 'Windows 42', 'Test', '1.00 GB', '50%'])
  assert.equal(rows[0][10], 'v0.10.0 (online)')
  assert.equal(rows[1][0], 'maintenance')
  assert.deepEqual(tableExportRows([]), [])
})

test('exports only the filtered and sorted system snapshot, including peripheral filters', () => {
  const printer = { printers: [{ name: 'HP Office', port: 'USB001' }], devices: [] }
  const systems = [
    { agent_id: 'a', computer_name: 'Alpha', domain: 'work', os_name: 'Windows 11 Pro', live_state: 'online', reported_at: 'yes', peripherals: printer },
    { agent_id: 'c', computer_name: 'Charlie', domain: 'work', os_name: 'Windows 11 Pro', live_state: 'online', reported_at: 'yes', peripherals: printer },
    { agent_id: 'b', computer_name: 'Beta', domain: 'work', os_name: 'Windows 11 Pro', live_state: 'offline', reported_at: 'yes', peripherals: printer },
  ]
  const filter = { q: '', domain: 'work', os: 'Windows 11', state: 'online', peripheralKind: 'printer', peripheralName: 'HP' }
  const search = { ids: new Set(['a', 'b', 'c']) }
  const filtered = filterSystems(systems, filter, search, true)
  const rows = tableExportRows(sortSystems(filtered, { key: 'computer_name', dir: 'desc' }))
  assert.deepEqual(rows.map((row) => row[1]), ['Charlie', 'Alpha'])
  assert.deepEqual(filterSystems(systems, filter, search, false), [])
  assert.deepEqual(filterSystems(systems, { ...filter, q: 'char' }, search, true).map((s) => s.agent_id), ['c'])
})

test('downloads a binary table workbook through the authenticated endpoint', async () => {
  const originalFetch = globalThis.fetch
  const blob = new Blob(['workbook'])
  let request
  globalThis.fetch = async (input, options) => {
    request = { input, options }
    return { ok: true, status: 200, blob: async () => blob }
  }
  try {
    const rows = [['online', 'host']]
    assert.equal(await exportSystemsTable(rows), blob)
    assert.match(request.input, /\/api\/v1\/export\/table$/)
    assert.equal(request.options.method, 'POST')
    assert.equal(request.options.credentials, 'same-origin')
    assert.deepEqual(JSON.parse(request.options.body), { rows })
    assert.equal(request.options.responseType, undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('limits user and release management navigation to administrators', () => {
  const props = { stats: { online: 0, offline: 0, maintenance: 0 }, theme: 'dark', calendar: 'gregorian' }
  const admin = renderToStaticMarkup(createElement(Header, { ...props, role: 'admin' }))
  const viewer = renderToStaticMarkup(createElement(Header, { ...props, role: 'viewer' }))
  assert.match(admin, /MORE/)
  assert.match(viewer, /MORE/)
  assert.doesNotMatch(viewer, />USERS</)
  assert.doesNotMatch(viewer, />RELEASES</)
  const panel = renderToStaticMarkup(createElement(ReleasesPanel, { onClose: () => {} }))
  assert.match(panel, /Uploading a release does not install it/)
})

test('shows update controls only to administrators and identifies unsupported agents', () => {
  const props = { agentId: 'agent-1', system: { agent_id: 'agent-1', computer_name: 'test' }, calendar: 'gregorian' }
  const admin = renderToStaticMarkup(createElement(SystemDrawer, { ...props, role: 'admin' }))
  const viewer = renderToStaticMarkup(createElement(SystemDrawer, { ...props, role: 'viewer' }))
  assert.match(admin, /This agent has not reported update capability/)
  assert.doesNotMatch(viewer, /AGENT UPDATES/)
  const capable = renderToStaticMarkup(createElement(SystemDrawer, {
    ...props, role: 'admin', system: { ...props.system, agent_update_target: 'windows-x64' },
  }))
  assert.match(capable, /aria-label="Release to install"/)
  assert.match(capable, /QUEUE UPDATE/)
  const x86 = renderToStaticMarkup(createElement(SystemDrawer, {
    ...props, role: 'admin', system: { ...props.system, agent_update_target: 'windows-x86' },
  }))
  assert.match(x86, /Windows x86 updates are disabled pending testing/)
  assert.doesNotMatch(x86, /QUEUE UPDATE/)
})

test('only offers agent releases for the correct architecture', () => {
  const releases = [
    { release_id: 'agent', manifest: { component: 'agent', target: 'windows-x64' } },
    { release_id: 'updater', manifest: { component: 'updater', target: 'windows-x64' } },
    { release_id: 'x86', manifest: { component: 'agent', target: 'windows-x86' } },
  ]
  assert.deepEqual(compatibleReleases(releases, 'windows-x64').map((release) => release.release_id), ['agent'])
})

test('uses the system update API for history and queue requests', async () => {
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input, options) => {
    requests.push({ input, options })
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ items: [] }) }
  }
  try {
    await listUpdateJobs('agent-1')
    await queueUpdate('agent-1', 'release-1')
    assert.match(requests[0].input, /\/systems\/agent-1\/updates$/)
    assert.equal(requests[0].options.method, undefined)
    assert.match(requests[1].input, /\/systems\/agent-1\/updates$/)
    assert.equal(requests[1].options.method, 'POST')
    assert.deepEqual(JSON.parse(requests[1].options.body), { release_id: 'release-1' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('sends peripheral search parameters safely', async () => {
  const originalFetch = globalThis.fetch
  let url
  globalThis.fetch = async (input) => {
    url = input
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ items: [] }) }
  }
  try {
    await listSystems('key', { peripheralKind: 'printer', peripheralName: '  HP & A%  ' })
    const parsed = new URL(url)
    assert.equal(parsed.searchParams.get('peripheral_kind'), 'printer')
    assert.equal(parsed.searchParams.get('peripheral_name'), 'HP & A%')
    assert.equal(parsed.searchParams.get('limit'), '2000')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('displays the current health fields, including zero and false', () => {
  const html = renderSystem({
    platform: 'Windows',
    uptime_secs: 0,
    clock_skew_secs: 0,
    pending_reboot: false,
    gpu_model: 'Test GPU',
    windows_activation: 'Activated',
  })
  assert.match(html, /0d 0h/)
  assert.match(html, /0s/)
  assert.match(html, />No</)
  assert.match(html, /Test GPU/)
  assert.match(html, /Activated/)
})

test('shows missing health fields as unknown and renders updated reports', () => {
  const initial = renderSystem({ platform: 'Linux' })
  assert.doesNotMatch(initial, /undefineds|>No</)
  assert.match(initial, /N\/A/)

  const updated = renderSystem({
    uptime_secs: 90000,
    clock_skew_secs: -4,
    pending_reboot: true,
    gpu_model: 'Updated GPU',
  })
  assert.match(updated, /1d 1h/)
  assert.match(updated, /-4s/)
  assert.match(updated, /YES/)
  assert.match(updated, /Updated GPU/)
})

test('uses the server offline threshold rather than a fixed heartbeat interval', () => {
  const now = Date.parse('2026-01-01T00:10:00Z')
  const system = {
    last_seen: '2026-01-01T00:05:00Z',
    offline_threshold_secs: 600,
    live_state: 'online',
  }
  assert.equal(currentLiveState(system, now), 'online')
  assert.equal(currentLiveState(system, now + 301000), 'offline')
  assert.equal(currentLiveState({ ...system, maintenance: true }, now), 'maintenance')
  assert.equal(currentLiveState({ ...system, last_seen: null }, now), 'never')
  assert.equal(currentLiveState({ ...system, offline_threshold_secs: undefined }, now), 'online')
})

test('uses the newest valid ping for status without confusing it with agent heartbeat', () => {
  const now = Date.parse('2026-01-01T00:10:00Z')
  const system = {
    agent_id: 'a', reported_at: '2026-01-01T00:00:00Z',
    last_seen: '2026-01-01T00:04:00Z', offline_threshold_secs: 600,
    live_state: 'online', ip_addresses: ['192.0.2.1'],
  }
  const down = applyPingResult(system, { reachable: false, address: '192.0.2.1', checked_at: '2026-01-01T00:09:00Z' })
  assert.equal(currentLiveState(down, now), 'offline')
  const up = applyPingResult(down, { reachable: true, address: '192.0.2.1', checked_at: '2026-01-01T00:10:00Z' })
  assert.equal(currentLiveState(up, now), 'online')
  assert.equal(currentLiveState({ ...up, last_seen: '2026-01-01T00:10:01Z' }, now + 1000), 'online')
  assert.equal(currentLiveState({ ...down, last_seen: '2026-01-01T00:09:01Z' }, now), 'online')
  assert.equal(currentLiveState({ ...down, maintenance: true }, now), 'maintenance')
  assert.equal(currentLiveState({ ...down, ip_addresses: ['192.0.2.2'] }, now), 'online')
  assert.equal(currentLiveState(down, now + 601000), 'offline')
  assert.equal(applyPingResult(up, { reachable: false, address: '192.0.2.1', checked_at: '2026-01-01T00:09:00Z' }), up)
  assert.equal(applyPingResult(up, { reachable: false, address: '192.0.2.2', checked_at: '2026-01-01T00:11:00Z' }), up)
  assert.equal(currentLiveState({ ...down, ip_addresses: ['192.0.2.1/32'] }, now), 'offline')
  const [merged] = mergeSystemSnapshots([up], [system])
  assert.equal(currentLiveState(merged, now), 'online')
  assert.equal(merged.ping_checked_at, up.ping_checked_at)
  const html = renderToStaticMarkup(createElement(HackTable, {
    systems: [{ ...down, live_state: currentLiveState(down, now) }],
    pendingRefresh: {}, flashSet: {}, sort: {}, calendar: 'gregorian',
  }))
  assert.match(html, /aria-label="System status: offline"/)
})

test('advances uptime from the last boot while online and freezes it when offline', () => {
  const now = Date.parse('2026-01-02T00:00:00Z')
  const system = {
    last_boot: '2026-01-01T22:30:00Z',
    last_seen: '2026-01-01T23:59:30Z',
    offline_threshold_secs: 600,
    uptime_secs: 0,
  }
  assert.equal(fmtUptime(system, now), '0d 1h 30m')
  assert.equal(fmtUptime(system, now + 3600000), '0d 1h 29m')
  assert.equal(fmtUptime({ uptime_secs: 42 }, now), '0d 0h 0m')
  assert.equal(fmtUptime({}, now), '—')
})

test('shows a user badge for signed in, signed out and unknown states', () => {
  const system = {
    agent_id: 'agent-1', computer_name: 'test-host', console_user: 'DOMAIN\\alice',
    last_seen: new Date().toISOString(), offline_threshold_secs: 600, live_state: 'online',
    reported_at: new Date().toISOString(), drives: [],
  }
  function render(status, overrides = {}) {
    return renderToStaticMarkup(createElement(HackTable, {
      systems: [{ ...system, console_user_logged_in: status, ...overrides }],
      pendingRefresh: {}, flashSet: {}, sort: {}, calendar: 'gregorian',
    }))
  }
  assert.match(render(true), /● IN/)
  assert.match(render(false), /○ OUT/)
  assert.match(render(null), /\? UNKNOWN/)
  assert.match(render(true, { last_seen: '2020-01-01T00:00:00Z' }), /\? UNKNOWN/)
  assert.match(render(false), /alice/)
  assert.equal(userSessionStatus({ ...system, console_user_logged_in: false }), 'signed out')
})
