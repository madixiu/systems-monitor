import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { currentLiveState, fmtUptime, userSessionStatus } from '../src/lib/format.js'

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' })
after(() => vite.close())
const { default: SystemDrawer } = await vite.ssrLoadModule('/src/components/SystemDrawer.jsx')
const { PeripheralInventory } = await vite.ssrLoadModule('/src/components/SystemDrawer.jsx')
const { default: HackTable } = await vite.ssrLoadModule('/src/components/HackTable.jsx')
const { default: FilterBar } = await vite.ssrLoadModule('/src/components/FilterBar.jsx')
const { default: Header } = await vite.ssrLoadModule('/src/components/Header.jsx')
const { default: ReportPage } = await vite.ssrLoadModule('/src/components/ReportPage.jsx')
const { listSystems, removeSystem } = await vite.ssrLoadModule('/src/api.js')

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

test('exposes existing and new themes and shows the selected theme', () => {
  const html = renderToStaticMarkup(createElement(Header, {
    stats: { online: 0, offline: 0, maintenance: 0 },
    theme: 'dracula', calendar: 'gregorian',
  }))
  assert.match(html, /aria-label="Choose theme"/)
  assert.match(html, /value="dark"/)
  assert.match(html, /value="light"/)
  assert.match(html, /value="dracula" selected/)
  assert.match(html, /Tokyo Night/)
  assert.match(html, /Catppuccin Mocha/)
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
    assert.equal(request.options.headers['X-API-Key'], 'test-key')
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
