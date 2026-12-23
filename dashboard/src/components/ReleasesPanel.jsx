import { useEffect, useState } from 'react'
import { listReleases, publishRelease } from '../api'

const MAX_BYTES = 48 * 1024 * 1024

function readBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Could not read the binary'))
    reader.onload = () => {
      if (typeof reader.result !== 'string' || !reader.result.includes(',')) {
        reject(new Error('Could not encode the binary'))
      } else {
        resolve(reader.result.slice(reader.result.indexOf(',') + 1))
      }
    }
    reader.readAsDataURL(file)
  })
}

export default function ReleasesPanel({ onClose }) {
  const [releases, setReleases] = useState([])
  const [manifest, setManifest] = useState(null)
  const [binary, setBinary] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function load() {
    const result = await listReleases()
    setReleases(result.items)
  }
  useEffect(() => { load().catch((err) => setError(err.message)) }, [])

  async function upload(event) {
    event.preventDefault()
    if (!manifest || !binary) return
    setError('')
    setBusy(true)
    try {
      if (manifest.size > 16384) throw new Error('Manifest is too large')
      if (binary.size > MAX_BYTES) throw new Error('Binary exceeds the 48 MiB limit')
      const parsed = JSON.parse(await manifest.text())
      await publishRelease(parsed, await readBase64(binary))
      event.target.reset()
      setManifest(null)
      setBinary(null)
      await load()
    } catch (err) {
      setError(err.message)
    } finally { setBusy(false) }
  }

  return (
    <>
      <div className="fixed inset-0 z-40" style={{ background: 'rgba(0,0,0,0.5)' }} onClick={onClose} />
      <div className="fixed top-0 right-0 bottom-0 z-50 flex flex-col border-l overflow-auto p-4 gap-4"
        style={{ width: 'min(720px, 100vw)', background: 'var(--bg-panel)', borderColor: 'var(--border-bright)' }}>
        <div className="flex justify-between"><strong>AGENT RELEASES</strong><button onClick={onClose}>✕</button></div>
        <p className="text-xs" style={{ color: 'var(--fg-mute)' }}>
          Upload an agent binary and its signed manifest. The server verifies both against the configured public key.
        </p>
        {error && <div role="alert" style={{ color: 'var(--red)' }}>{error}</div>}
        <form onSubmit={upload} className="flex flex-col gap-3 text-xs">
          <label>Signed manifest <input required type="file" accept=".json,application/json"
            onChange={(e) => setManifest(e.target.files?.[0] || null)} /></label>
          <label>Agent executable <input required type="file" accept=".exe,application/octet-stream"
            onChange={(e) => setBinary(e.target.files?.[0] || null)} /></label>
          <button disabled={busy || !manifest || !binary} className="border px-2 py-1 self-start">
            {busy ? 'VERIFYING...' : 'UPLOAD RELEASE'}
          </button>
        </form>
        <div className="text-xs" style={{ color: 'var(--fg-mute)' }}>Uploading a release does not install it.</div>
        {releases.map((release) => (
          <div key={release.release_id} className="border p-2 text-xs" style={{ borderColor: 'var(--border)' }}>
            <strong>v{release.manifest.version}</strong> · {release.manifest.component} · {release.manifest.target} · {release.created_by}
          </div>
        ))}
      </div>
    </>
  )
}
