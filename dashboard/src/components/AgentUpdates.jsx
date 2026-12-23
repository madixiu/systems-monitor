import { useEffect, useState } from 'react'
import { listReleases, listUpdateJobs, queueUpdate } from '../api'

export function compatibleReleases(releases, target) {
  return releases.filter((release) => release.manifest.target === target && release.manifest.component === 'agent')
}

export default function AgentUpdates({ system }) {
  const [releases, setReleases] = useState([])
  const [jobs, setJobs] = useState([])
  const [selected, setSelected] = useState('')
  const [error, setError] = useState('')
  const [releaseError, setReleaseError] = useState('')
  const [historyError, setHistoryError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    listReleases()
      .then((available) => { if (active) setReleases(available.items) })
      .catch((err) => { if (active) setReleaseError(`Could not load releases: ${err.message}`) })
    async function loadJobs() {
      try {
        const history = await listUpdateJobs(system.agent_id)
        if (active) {
          setJobs(history.items)
          setHistoryError('')
        }
      } catch (err) {
        if (active) setHistoryError(`Could not load update history: ${err.message}`)
      }
    }
    loadJobs()
    const timer = setInterval(loadJobs, 5000)
    return () => { active = false; clearInterval(timer) }
  }, [system.agent_id])

  const compatible = compatibleReleases(releases, system.agent_update_target)

  async function submit(event) {
    event.preventDefault()
    if (!selected) return
    setError('')
    setBusy(true)
    try {
      await queueUpdate(system.agent_id, selected)
      setSelected('')
    } catch (err) {
      setError(err.message)
      setBusy(false)
      return
    }
    try {
      const history = await listUpdateJobs(system.agent_id)
      setJobs(history.items)
    } catch (err) {
      setHistoryError(`Could not load update history: ${err.message}`)
    } finally { setBusy(false) }
  }

  return (
    <div className="border-b p-3 text-xs" style={{ borderColor: 'var(--border)' }}>
      <strong>AGENT UPDATES</strong>
      {!system.agent_update_target ? (
        <p className="mt-1" style={{ color: 'var(--fg-mute)' }}>This agent has not reported update capability.</p>
      ) : system.agent_update_target === 'windows-x86' ? (
        <p className="mt-1" style={{ color: 'var(--fg-mute)' }}>Windows x86 updates are disabled pending testing.</p>
      ) : (
        <form className="flex flex-wrap gap-2 mt-2" onSubmit={submit}>
          <select aria-label="Release to install" value={selected} onChange={(e) => setSelected(e.target.value)}
            className="bg-transparent border px-2 py-1">
            <option value="">Select a release</option>
            {compatible.map((release) => (
              <option key={release.release_id} value={release.release_id}>
                {release.manifest.component} v{release.manifest.version}
              </option>
            ))}
          </select>
          <button type="submit" className="border px-2 py-1" disabled={busy || !selected}>QUEUE UPDATE</button>
        </form>
      )}
      {error && <p role="alert" style={{ color: 'var(--red)' }}>{error}</p>}
      {releaseError && <p role="alert" style={{ color: 'var(--red)' }}>{releaseError}</p>}
      {historyError && <p role="alert" style={{ color: 'var(--red)' }}>{historyError}</p>}
      {jobs.map((job) => (
        <p key={job.job_id} className="mt-1" style={{ color: 'var(--fg-dim)' }}>
          {job.component} v{job.version}: {job.status}{job.detail ? ` — ${job.detail}` : ''}
        </p>
      ))}
    </div>
  )
}
