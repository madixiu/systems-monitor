import { useEffect, useState } from 'react'
import { createUser, editUser, listUsers } from '../api'

export default function UsersPanel({ onClose }) {
  const [users, setUsers] = useState([])
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState('viewer')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function load() {
    const result = await listUsers()
    setUsers(result.items)
  }
  useEffect(() => { load().catch((err) => setError(err.message)) }, [])

  async function create(event) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      await createUser({ username: username.trim(), password, role })
      setUsername('')
      setPassword('')
      await load()
    } catch (err) {
      setError(err.message)
    } finally { setBusy(false) }
  }

  async function save(user, changes) {
    setError('')
    setBusy(true)
    try {
      await editUser(user.user_id, { role: user.role, disabled: user.disabled, ...changes })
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
        <div className="flex justify-between"><strong>USER MANAGEMENT</strong><button onClick={onClose}>✕</button></div>
        {error && <div role="alert" style={{ color: 'var(--red)' }}>{error}</div>}
        <form onSubmit={create} className="flex flex-wrap gap-2 text-xs">
          <input required value={username} onChange={(e) => setUsername(e.target.value)} placeholder="username"
            autoComplete="off" className="bg-transparent border px-2 py-1" />
          <input required type="password" minLength={12} value={password} onChange={(e) => setPassword(e.target.value)}
            placeholder="password (12+ characters)" autoComplete="new-password" className="bg-transparent border px-2 py-1" />
          <select value={role} onChange={(e) => setRole(e.target.value)} className="bg-transparent border px-2 py-1">
            <option value="viewer">Viewer</option><option value="operator">Operator</option><option value="admin">Administrator</option>
          </select>
          <button disabled={busy} className="border px-2 py-1">CREATE</button>
        </form>
        <p className="text-xs" style={{ color: 'var(--fg-mute)' }}>Changing an account signs it out. At least one administrator must remain enabled.</p>
        {users.map((user) => (
          <UserRow key={user.user_id} user={user} busy={busy} onSave={save} />
        ))}
      </div>
    </>
  )
}

function UserRow({ user, busy, onSave }) {
  const [password, setPassword] = useState('')
  return (
    <div className="border p-2 flex flex-wrap items-center gap-2 text-xs" style={{ borderColor: 'var(--border)' }}>
      <strong>{user.username}</strong>
      <select aria-label={`Role for ${user.username}`} value={user.role} disabled={busy}
        onChange={(e) => onSave(user, { role: e.target.value })} className="bg-transparent border px-2 py-1">
        <option value="viewer">Viewer</option><option value="operator">Operator</option><option value="admin">Administrator</option>
      </select>
      <button disabled={busy} onClick={() => onSave(user, { disabled: !user.disabled })} className="border px-2 py-1">
        {user.disabled ? 'ENABLE' : 'DISABLE'}
      </button>
      <input type="password" minLength={12} value={password} onChange={(e) => setPassword(e.target.value)}
        aria-label={`New password for ${user.username}`} placeholder="new password" autoComplete="new-password"
        className="bg-transparent border px-2 py-1" />
      <button disabled={busy || password.length < 12} onClick={() => { onSave(user, { password }); setPassword('') }}
        className="border px-2 py-1">RESET PASSWORD</button>
    </div>
  )
}
