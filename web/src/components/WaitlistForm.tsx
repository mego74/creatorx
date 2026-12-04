import { Check } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import type { WaitlistRole } from '@shared/types'
import { api } from '@/lib/api'

const ROLES: { id: WaitlistRole; label: string; promise: string }[] = [
  { id: 'investor', label: 'I want to invest', promise: 'when the first creators are listed' },
  { id: 'creator', label: 'I am a creator', promise: 'when you can apply to list' },
]

/**
 * The first page's waiting list. One address per person and role; the server
 * answers the same whether or not the address was already there.
 */
export function WaitlistForm() {
  const [role, setRole] = useState<WaitlistRole>('investor')
  const [form, setForm] = useState({ email: '', name: '', channel: '' })
  const [state, setState] = useState<'idle' | 'sending' | 'done'>('idle')
  const [error, setError] = useState<string | null>(null)
  const chosen = ROLES.find((r) => r.id === role)!

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setState('sending')
    setError(null)
    try {
      await api.joinWaitlist({
        role,
        email: form.email,
        name: form.name.trim() || undefined,
        channel: role === 'creator' ? form.channel.trim() || undefined : undefined,
      })
      setState('done')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.')
      setState('idle')
    }
  }

  if (state === 'done') {
    return (
      <div className="flex h-full flex-col justify-center" role="status">
        <div className="grid size-11 place-items-center rounded-full border-[1.5px] border-ink">
          <Check size={20} />
        </div>
        <h3 className="mt-4 text-[26px]">You are on the list.</h3>
        <p className="mt-2 max-w-sm text-[14.5px] leading-relaxed text-ink-2">
          We will write to <strong className="font-semibold text-ink">{form.email.trim().toLowerCase()}</strong> {chosen.promise}.
        </p>
        <button
          className="mt-5 self-start text-[13px] underline underline-offset-2 hover:text-ink"
          onClick={() => {
            setForm({ email: '', name: '', channel: '' })
            setState('idle')
          }}
        >
          Add another address
        </button>
      </div>
    )
  }

  return (
    <form onSubmit={submit} className="space-y-3.5">
      <div className="seg w-full" role="group" aria-label="Who you are">
        {ROLES.map((r) => (
          <button key={r.id} type="button" aria-pressed={role === r.id} onClick={() => setRole(r.id)}>
            {r.label}
          </button>
        ))}
      </div>
      <label className="block">
        <span className="kicker">Email</span>
        <input
          className="field mt-1"
          type="email"
          autoComplete="email"
          required
          maxLength={200}
          placeholder="you@example.com"
          value={form.email}
          onChange={(e) => setForm({ ...form, email: e.target.value })}
        />
      </label>
      <label className="block">
        <span className="kicker">Name · optional</span>
        <input className="field mt-1" autoComplete="name" maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </label>
      {role === 'creator' && (
        <label className="block">
          <span className="kicker">Your channel · optional</span>
          <input
            className="field mt-1"
            maxLength={200}
            placeholder="youtube.com/@yourchannel"
            value={form.channel}
            onChange={(e) => setForm({ ...form, channel: e.target.value })}
          />
        </label>
      )}
      {error && <p className="text-[13px] text-down">{error}</p>}
      <button className="btn btn-ink btn-lg w-full" disabled={state === 'sending'}>
        {state === 'sending' ? 'One moment…' : 'Join the waiting list'}
      </button>
      <p className="text-[11.5px] leading-relaxed text-ink-3">We will use your address to tell you {chosen.promise}, and for nothing else.</p>
    </form>
  )
}
