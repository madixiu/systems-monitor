import { useState } from 'react'
import { API_URL, login } from '../api'

export default function KeyGate({ onSubmit }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function handleSubmit(e) {
    e.preventDefault()
    setError('')
    setBusy(true)
    try {
      const session = await login(username.trim(), password)
      setPassword('')
      onSubmit(session)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="h-full flex items-center justify-center p-8">
      <form onSubmit={handleSubmit} className="w-full max-w-md">
        <div className="mb-8 glow">
          <div className="text-2xl font-bold">PAK://MONITOR</div>
          <div className="text-xs mt-2" style={{ color: 'var(--fg-mute)' }}>sign in to continue</div>
        </div>
        <div className="text-xs mb-3" style={{ color: 'var(--fg-dim)' }}>API_ENDPOINT: {API_URL}</div>
        <label className="block text-xs mb-3">
          USERNAME
          <input required autoFocus autoComplete="username" value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="w-full bg-transparent border px-3 py-2 mt-1 text-sm"
            style={{ borderColor: 'var(--border)', color: 'var(--fg)' }} />
        </label>
        <label className="block text-xs mb-4">
          PASSWORD
          <input required type="password" autoComplete="current-password" value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full bg-transparent border px-3 py-2 mt-1 text-sm"
            style={{ borderColor: 'var(--border)', color: 'var(--fg)' }} />
        </label>
        {error && <div role="alert" className="mb-4 text-xs" style={{ color: 'var(--red)' }}>[ERR] {error}</div>}
        <button type="submit" disabled={busy} className="w-full border px-4 py-2 text-sm hover:opacity-80 transition"
          style={{ borderColor: 'var(--green)', color: 'var(--green)' }}>
          {busy ? 'SIGNING IN...' : 'SIGN IN'}
        </button>
      </form>
    </div>
  )
}
