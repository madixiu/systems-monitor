export const API_URL = import.meta.env.VITE_API_URL || 'http://172.16.235.235:8080'

export async function apiFetch(path, key, opts = {}) {
  const { responseType, ...fetchOptions } = opts
  const res = await fetch(`${API_URL}${path}`, {
    ...fetchOptions,
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  })
  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('pak-session-expired'))
    }
    const text = await res.text().catch(() => '')
    throw new Error(`${res.status} ${res.statusText}: ${text}`)
  }
  if (res.status === 204) return null
  if (responseType === 'blob') return res.blob()
  const ct = res.headers.get('content-type') || ''
  return ct.includes('application/json') ? res.json() : res.text()
}

export async function exportSystemsTable(rows) {
  return apiFetch('/api/v1/export/table', null, {
    method: 'POST',
    body: JSON.stringify({ rows }),
    responseType: 'blob',
  })
}

export async function login(username, password) {
  return apiFetch('/api/v1/login', null, { method: 'POST', body: JSON.stringify({ username, password }) })
}

export async function currentSession() {
  return apiFetch('/api/v1/session')
}

export async function logout() {
  return apiFetch('/api/v1/logout', null, { method: 'POST' })
}

export async function listUsers() {
  return apiFetch('/api/v1/users')
}

export async function createUser(user) {
  return apiFetch('/api/v1/users', null, { method: 'POST', body: JSON.stringify(user) })
}

export async function editUser(id, user) {
  return apiFetch(`/api/v1/users/${id}`, null, { method: 'PUT', body: JSON.stringify(user) })
}

export async function listReleases() {
  return apiFetch('/api/v1/releases')
}

export async function publishRelease(manifest, binaryBase64) {
  return apiFetch('/api/v1/releases', null, {
    method: 'POST', body: JSON.stringify({ manifest, binary_base64: binaryBase64 }),
  })
}

export async function listUpdateJobs(id) {
  return apiFetch(`/api/v1/systems/${id}/updates`)
}

export async function queueUpdate(id, releaseId) {
  return apiFetch(`/api/v1/systems/${id}/updates`, null, {
    method: 'POST', body: JSON.stringify({ release_id: releaseId }),
  })
}

export async function listSystems(key, filters = {}) {
  const params = new URLSearchParams({ limit: '2000' })
  if (filters.peripheralKind) params.set('peripheral_kind', filters.peripheralKind)
  if (filters.peripheralName?.trim()) params.set('peripheral_name', filters.peripheralName.trim())
  return apiFetch(`/api/v1/systems?${params}`, key)
}

export async function getSystem(key, id) {
  return apiFetch(`/api/v1/systems/${id}`, key)
}

export async function removeSystem(key, id) {
  return apiFetch(`/api/v1/systems/${id}`, key, { method: 'DELETE' })
}

export async function getStats(key) {
  return apiFetch('/api/v1/stats', key)
}

export async function forceRefresh(key, id) {
  return apiFetch(`/api/v1/systems/${id}/force-refresh`, key, { method: 'POST' })
}

export async function pingSystem(key, id) {
  return apiFetch(`/api/v1/systems/${id}/ping`, key, { method: 'POST' })
}

export async function setMaintenance(key, id, on) {
  return apiFetch(`/api/v1/systems/${id}/maintenance`, key, {
    method: 'POST',
    body: JSON.stringify({ on }),
  })
}

export async function listNotes(key, id) {
  return apiFetch(`/api/v1/systems/${id}/notes`, key)
}

export async function addNote(key, id, body, author = 'admin') {
  return apiFetch(`/api/v1/systems/${id}/notes`, key, {
    method: 'POST',
    body: JSON.stringify({ body, author }),
  })
}

export async function listAgents(key) {
  return apiFetch('/api/v1/agents', key)
}

export async function revokeAgent(key, agentId) {
  return apiFetch(`/api/v1/agents/${agentId}/revoke`, key, { method: 'POST' })
}

export async function reinstateAgent(key, agentId) {
  return apiFetch(`/api/v1/agents/${agentId}/reinstate`, key, { method: 'POST' })
}