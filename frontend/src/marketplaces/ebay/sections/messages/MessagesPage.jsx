import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../../../../auth/AuthContext'
import RequireShopSection from '../../../../components/RequireShopSection'
import { useShopSection } from '../../../../hooks/useShopSection'
import { api, queryString } from '../../../../lib/api'
import Button from '../../../../components/ui/Button'
import { EmptyState, ErrorState, Spinner } from '../../../../components/ui/Feedback'
import { Select } from '../../../../components/ui/Input'
import Pagination from '../../../../components/ui/Pagination'
import { useApi } from '../../../../hooks/useApi'
import { useSyncReload } from '../../../../hooks/useLiveEvents'
import ConversationList from './ConversationList'
import ThreadView from './ThreadView'
import PageHeader from '../../ui/PageHeader'
import StatusPills from '../../ui/StatusPills'
import { INBOX_PILLS, nextActive, sortConvos } from './messagesView'

export default function MessagesPage() {
  const { token, isAdmin } = useAuth()
  const section = useShopSection()
  const marketplace = section?.marketplace
  const [searchParams, setSearchParams] = useSearchParams()
  const paramType = searchParams.get('type')
  const type = INBOX_PILLS.some((p) => p.key === paramType) ? paramType : 'buyers'
  const [status, setStatus] = useState('open')
  const [pageState, setPageState] = useState({ type, page: 1 })
  const page = pageState.type === type ? pageState.page : 1
  const setPage = (nextPage) => setPageState({ type, page: nextPage })
  const [convos, setConvos] = useState([])
  const [counts, setCounts] = useState({})
  const [meta, setMeta] = useState({ page: 1, pages: 1, total: 0 })
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState('')
  const [activeId, setActiveId] = useState(null)
  const [mobileThread, setMobileThread] = useState(false)
  // Pick a thread automatically on the next load (first load, or a new filter/page) only.
  const autoPick = useRef(true)

  const shopsRes = useApi(token ? '/api/shops' : null)
  const shops = useMemo(() => shopsRes.data || [], [shopsRes.data])
  const shopIds = useMemo(
    () => shops.filter((shop) => shop.marketplace === marketplace).map((shop) => shop._id),
    [shops, marketplace],
  )
  const noShopForTab = Boolean(marketplace) && !shopsRes.loading && shopIds.length === 0
  const tabShops = shops.filter((shop) => shop.marketplace === marketplace)
  const autoReplyOn = tabShops.length > 0 && tabShops.every((shop) => shop.aiReplyEnabled)
  const [savingAi, setSavingAi] = useState(false)

  const toggleAutoReply = async () => {
    setSavingAi(true)
    try {
      await Promise.all(
        tabShops.map((shop) => api.patch(`/api/ebay/shops/${shop._id}/ai-reply`, { enabled: !autoReplyOn }, token)),
      )
      await shopsRes.refetch()
    } catch (err) {
      setError(`Could not change AI auto-reply: ${err.message}`)
    } finally {
      setSavingAi(false)
    }
  }

  const handleSyncInbox = async () => {
    setSyncing(true)
    try {
      const data = await api.post('/api/ebay/messages/sync', {}, token)
      const problems = (data.results || []).map((item) => item.error).filter(Boolean)
      setError(problems.join(' '))
      await fetchConvos()
    } catch (err) {
      setError(`Sync failed: ${err.message}`)
    } finally {
      setSyncing(false)
    }
  }

  // Every pill's number, summed over this tab's shops.
  const fetchCounts = async () => {
    try {
      const parts = await Promise.all((shopIds.length ? shopIds : [undefined]).map((id) =>
        api.get(`/api/ebay/messages/conversations/counts${queryString({ status, shopId: id })}`, token)))
      const sum = {}
      for (const part of parts) for (const [key, n] of Object.entries(part || {})) sum[key] = (sum[key] || 0) + Number(n || 0)
      setCounts(sum)
    } catch {
      setCounts({})
    }
  }

  const fetchConvos = async ({ quiet = false } = {}) => {
    if (!marketplace || shopsRes.loading) return
    if (noShopForTab) {
      setConvos([])
      setMeta({ page: 1, pages: 1, total: 0 })
      setActiveId(null)
      setLoading(false)
      return
    }
    if (!quiet) setLoading(true)
    setError('')
    fetchCounts()
    try {
      const base = { status, type, page, limit: 20 }
      let res
      if (marketplace === 'all' || shopIds.length <= 1) {
        res = await api.get(
          `/api/ebay/messages/conversations${queryString({ ...base, shopId: shopIds[0] })}`,
          token,
        )
      } else {
        // Multiple shops share a marketplace: fan out locally, merge newest-first.
        const parts = await Promise.all(
          shopIds.map((id) =>
            api.get(`/api/ebay/messages/conversations${queryString({ ...base, shopId: id })}`, token),
          ),
        )
        const merged = sortConvos(parts.flatMap((p) => p.data || []))
        res = { data: merged, page: 1, pages: 1, total: parts.reduce((n, p) => n + (p.total || 0), 0) }
      }
      setConvos(res.data)
      setMeta({ page: res.page, pages: res.pages, total: res.total })
      setActiveId((current) => nextActive({ activeId: current, list: res.data, auto: autoPick.current }))
      autoPick.current = false
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { autoPick.current = true; fetchConvos() }, [marketplace, status, type, page, shopsRes.loading]) // eslint-disable-line react-hooks/exhaustive-deps

  // The sync worker checks the inbox in the background; reload when it finishes.
  const [threadRefresh, setThreadRefresh] = useState(0)
  useSyncReload('inbox', marketplace, (event) => {
    if (syncing) return
    fetchConvos({ quiet: true })
    if (event.newMessages || event.updatedThreads) setThreadRefresh((n) => n + 1)
  })

  if (!section) return <RequireShopSection />

  return (
    <div className="flex h-[calc(100dvh-4rem-2rem)] sm:h-[calc(100vh-4rem-3rem)] min-h-[480px] flex-col">
      <PageHeader
        title="eBay messages"
        summary={meta.total ? `${meta.total} conversation${meta.total === 1 ? '' : 's'}${type === 'unread' ? ' with unread messages' : ''}` : ''}
        actions={<div className="flex flex-wrap items-center gap-2">
          {isAdmin && tabShops.length > 0 && (
            <button
              type="button"
              role="switch"
              aria-checked={autoReplyOn}
              onClick={toggleAutoReply}
              disabled={savingAi}
              title="When on, the AI answers new buyer messages in this shop. Refunds and complaints are passed to you."
              className="flex items-center gap-2 rounded-lg border border-gray-300 px-2.5 py-1.5 text-xs sm:text-sm disabled:opacity-60 dark:border-slate-700"
            >
              <span className={`relative h-5 w-9 rounded-full transition-colors ${autoReplyOn ? 'bg-indigo-600' : 'bg-gray-300'}`}>
                <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${autoReplyOn ? 'left-[18px]' : 'left-0.5'}`} />
              </span>
              AI auto-reply {autoReplyOn ? 'on' : 'off'}
            </button>
          )}
          <div className="w-[120px]">
            <Select
              value={status}
              onChange={(e) => { setStatus(e.target.value); setPage(1) }}
              options={[{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }, { value: 'all', label: 'Open & closed' }]}
              aria-label="Conversation state"
            />
          </div>
          <Button onClick={handleSyncInbox} disabled={syncing} size="sm">
            {syncing ? 'Syncing…' : 'Sync inbox'}
          </Button>
        </div>}
      />
      <div className="mt-2">
        <StatusPills
          pills={INBOX_PILLS.map((p) => ({ ...p, count: p.key === type ? meta.total : counts[p.key] ?? null }))}
          active={type}
          onChange={(k) => {
            setPageState({ type: k, page: 1 })
            setSearchParams((prev) => {
              const next = new URLSearchParams(prev)
              if (k === 'buyers') next.delete('type')
              else next.set('type', k)
              return next
            }, { replace: true })
          }}
        />
      </div>

      <div className="mt-3 flex min-h-0 flex-1 overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className={`flex w-full min-h-0 flex-col border-r border-gray-200 md:w-[320px] md:shrink-0 ${mobileThread ? 'hidden md:flex' : 'flex'} dark:border-slate-800`}>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading || shopsRes.loading ? <Spinner /> : error ? <ErrorState message={error} onRetry={fetchConvos} /> :
              convos.length === 0 ? <EmptyState message={noShopForTab ? `Connect ${section.label} in Settings` : 'No conversations'} /> : (
                <ConversationList convos={convos} activeId={activeId} onSelect={(id) => {
                  const picked = convos.find((c) => c._id === id)
                  // Opening reads it: the Unread pill loses it at once (the next load confirms).
                  if (picked?.unreadCount > 0 && picked.replyable !== false) setCounts((c) => ({ ...c, unread: Math.max(0, (c.unread || 0) - 1) }))
                  setActiveId(id); setMobileThread(true); setConvos((list) => list.map((c) => (c._id === id ? { ...c, unreadCount: 0 } : c)))
                }} />
              )}
          </div>
          <div className="border-t border-gray-100 px-3 dark:border-slate-800">
            <Pagination page={meta.page} pages={meta.pages} total={meta.total} onPage={setPage} />
          </div>
        </div>
        <div className={`min-h-0 min-w-0 flex-1 ${mobileThread ? 'flex flex-col' : 'hidden md:flex md:flex-col'}`}>
          <ThreadView convoId={activeId} refreshKey={threadRefresh} onChanged={fetchConvos} onBack={() => setMobileThread(false)} />
        </div>
      </div>
    </div>
  )
}
