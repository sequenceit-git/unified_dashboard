import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../../../../auth/AuthContext'
import { api } from '../../../../lib/api'
import Badge from '../../../../components/ui/Badge'
import Button from '../../../../components/ui/Button'
import { EmptyState, ErrorState, Spinner } from '../../../../components/ui/Feedback'
import { Select } from '../../../../components/ui/Input'
import { itemCard } from './messagesView'

export default function ThreadView({ convoId, refreshKey = 0, onChanged, onBack }) {
  const { token } = useAuth()
  const [thread, setThread] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [templates, setTemplates] = useState([])
  const [busy, setBusy] = useState(false)
  const [sendError, setSendError] = useState('')

  const load = async ({ quiet = false } = {}) => {
    if (!convoId) return
    if (!quiet) setLoading(true)
    setError('')
    try {
      const [t, tmps] = await Promise.all([
        api.get(`/api/ebay/messages/conversations/${convoId}`, token),
        api.get(`/api/ebay/messages/templates?shopId=`, token).catch(() => []),
      ])
      setThread(t)
      setTemplates(Array.isArray(tmps) ? tmps : [])
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { setDraft(''); setSendError(''); load() }, [convoId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (refreshKey) load({ quiet: true }) }, [refreshKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const send = async () => {
    // One send at a time (Ctrl/⌘+Enter pressed twice must not message the buyer twice).
    if (busy || !draft.trim()) return
    setBusy(true)
    setSendError('')
    try {
      await api.post(`/api/ebay/messages/conversations/${convoId}/messages`, { text: draft }, token)
      setDraft('')
      await load()
      onChanged()
    } catch (e) {
      setSendError(e.message)
    } finally {
      setBusy(false)
    }
  }

  const update = async (changes) => {
    await api.patch(`/api/ebay/messages/conversations/${convoId}`, changes, token)
    await load()
    onChanged()
  }

  const toggleStatus = () => update({ status: thread.status === 'open' ? 'closed' : 'open' })
  const toggleAi = () => update({ aiEnabled: !thread.aiEnabled })

  const card = itemCard(thread)

  if (!convoId) return <div className="grid flex-1 place-items-center p-6"><EmptyState message="Select a conversation" /></div>
  if (loading) return <div className="grid flex-1 place-items-center p-6"><Spinner /></div>
  if (error) return <div className="grid flex-1 place-items-center p-6"><ErrorState message={error} onRetry={load} /></div>

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-gray-100 px-3 sm:px-4 py-2.5 sm:py-3 dark:border-slate-800">
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
          <Button variant="secondary" size="sm" className="md:hidden shrink-0 px-2 py-1 text-xs" onClick={onBack}>← Back</Button>
          <span className="truncate font-medium text-sm sm:text-base">{thread.customerName || thread.externalThreadId}</span>
          <Badge>{thread.status}</Badge>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {thread.replyable !== false && (
            <Button
              variant="secondary"
              size="sm"
              className="px-2 sm:px-3 text-xs sm:text-sm"
              onClick={toggleAi}
              title="Turn the AI off to answer this buyer yourself. The shop switch must also be on."
            >
              AI {thread.aiEnabled ? 'on' : 'off'}
            </Button>
          )}
          <Button variant="secondary" size="sm" className="px-2 sm:px-3 text-xs sm:text-sm" onClick={toggleStatus}>
            {thread.status === 'open' ? 'Close' : 'Reopen'}
          </Button>
        </div>
      </div>

      {card && (
        <div className="flex items-center justify-between gap-3 border-b border-gray-100 bg-gray-50/70 px-4 py-2 text-sm dark:border-slate-800 dark:bg-slate-800/40">
          <span className="min-w-0">
            <span className="block truncate font-medium">{card.title}{card.more ? ` +${card.more} more` : ''}</span>
            <span className="text-xs text-gray-500 dark:text-slate-400">Order {card.orderId} · {card.units} unit{card.units === 1 ? '' : 's'}{card.total != null ? ` · $${Number(card.total).toFixed(2)}` : ''}</span>
          </span>
          {card.status && <Badge>{card.status}</Badge>}
        </div>
      )}

      {thread.aiError && (
        <p className="border-b border-yellow-200 bg-yellow-50 px-4 py-2 text-sm text-yellow-800 dark:border-yellow-900 dark:bg-yellow-950/40 dark:text-yellow-200">{thread.aiError}</p>
      )}

      {thread.replyable === false ? (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
          {thread.messages.map((m) => <NoticeCard key={m._id} message={m} />)}
        </div>
      ) : (
      <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-4">
        {thread.messages.map((m) => (
          <li key={m._id} className={`max-w-[85%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm ${m.direction === 'inbound' ? 'bg-gray-100 dark:bg-slate-800' : m.senderType === 'ai' ? 'ml-auto bg-purple-600 text-white' : 'ml-auto bg-indigo-600 text-white'}`}>
            {m.text && <p>{m.text}</p>}
            {m.attachments?.length > 0 && (
              <span className="mt-1 flex flex-wrap gap-1.5">
                {m.attachments.map((url, i) => (
                  <a key={url} href={url} target="_blank" rel="noreferrer" title="Open the photo">
                    <img src={url} alt={`Photo ${i + 1}`} loading="lazy" className="h-24 w-24 rounded-md border border-black/10 bg-white object-cover" />
                  </a>
                ))}
              </span>
            )}
            <p className={`mt-1 text-[11px] ${m.direction === 'inbound' ? 'text-gray-500 dark:text-slate-400' : 'text-indigo-200'}`}>
              {thread.replyable === false ? thread.customerName || 'Marketplace' : SENDER_LABEL[m.senderType] || m.senderType} · {m.sentAt && new Date(m.sentAt).toLocaleString()}
            </p>
          </li>
        ))}
      </ul>
      )}

      {thread.replyable === false ? (
        <p className="border-t border-gray-100 px-4 py-3 text-sm text-gray-500 dark:border-slate-800 dark:text-slate-400">This is an eBay notice. It cannot be answered.</p>
      ) : (
      <div className="border-t border-gray-100 px-4 py-3 dark:border-slate-800">
        {templates.length > 0 && (
          <div className="mb-2">
            <Select
              value=""
              onChange={(e) => {
                const t = templates.find((x) => x._id === e.target.value)
                if (t) setDraft(t.body)
              }}
              options={[{ value: '', label: 'Insert template…' }, ...templates.map((t) => ({ value: t._id, label: t.title }))]}
            />
          </div>
        )}

        <div className="flex items-end gap-2">
          <textarea
            value={draft}
            rows={2}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send() } }}
            placeholder="Write a reply to the buyer… (Ctrl/⌘ + Enter sends)"
            className="max-h-40 min-h-[44px] flex-1 resize-y rounded-lg border border-gray-300 bg-white px-3 py-2 text-base sm:text-sm focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900"
          />
          <Button disabled={busy || !draft.trim()} onClick={send}>{busy ? 'Sending…' : 'Send'}</Button>
        </div>
        {sendError && <p className="mt-2 text-sm text-red-600 dark:text-rose-400">{sendError}</p>}
      </div>
      )}
    </div>
  )
}

const SENDER_LABEL = { customer: 'Buyer', agent: 'You', ai: 'AI' }

/** An eBay notice: its email as text, with its buttons (dashboard links open here, eBay's in a new tab). */
export function NoticeCard({ message }) {
  const [title, ...rest] = String(message.text || '').split('\n')
  const body = rest.join('\n').trim()
  const links = message.links || []
  return (
    <article className="rounded-xl border border-gray-200 bg-white p-4 text-sm shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <header className="flex items-start justify-between gap-3">
        <h3 className="font-semibold text-gray-900 dark:text-slate-100">{title}</h3>
        <span className="shrink-0 text-[11px] text-gray-500 dark:text-slate-400">{message.sentAt && new Date(message.sentAt).toLocaleString()}</span>
      </header>
      {body && <p className="mt-2 whitespace-pre-wrap leading-relaxed text-gray-700 dark:text-slate-300">{body}</p>}
      {links.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {links.map((link, i) => {
            const style = `rounded-lg px-3 py-1.5 text-xs font-medium ${i === 0 ? 'bg-indigo-600 text-white hover:bg-indigo-700' : 'border border-gray-300 text-gray-700 hover:bg-gray-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800'}`
            return link.url.startsWith('/')
              ? <Link key={link.url} to={link.url} className={style}>{link.label}</Link>
              : <a key={link.url} href={link.url} target="_blank" rel="noreferrer" className={style}>{link.label} ↗</a>
          })}
        </div>
      )}
    </article>
  )
}
