const test = require('node:test')
const assert = require('node:assert/strict')
const { stubModules, freshRequire } = require('../../../../test/helpers/stub')

const chain = (v) => { const p = Promise.resolve(v); for (const m of ['select', 'sort', 'limit', 'lean', 'skip', 'populate']) p[m] = () => p; return p }

test('list line: text, else photos; the newest candidate wins', () => {
  const { messagePreview, newest, mediaUrls } = freshRequire('marketplaces/ebay/inboxLatest.js')
  assert.equal(messagePreview({ text: '  hi  ' }), 'hi')
  assert.equal(messagePreview({ text: '', attachments: ['a'] }), 'Photo')
  assert.equal(messagePreview({ text: '', attachments: ['a', 'b'] }), '2 photos')
  assert.deepEqual(mediaUrls({ messageMedia: [{ mediaUrl: 'u1' }, {}, { mediaUrl: 'u2' }] }), ['u1', 'u2'])
  const at = '2026-11-08T07:06:26.000Z'
  assert.deepEqual(newest({ at: '2026-11-07T10:57:46.000Z', preview: 'old' }, null, { at, preview: 'new' }, { at: 'bad' }), { at: new Date(at), preview: 'new' })
  assert.equal(newest({ at: at, preview: 'first' }, { at, preview: 'tie' }).preview, 'first')
})

/** The manager with an in-memory inbox: eBay's list says `listLatest`, the thread holds `threadMessages`. */
function load({ listRow, threadMessages, stored = [] }) {
  const convos = new Map()
  const messages = new Map(stored.map((m) => [m.externalMessageId, { ...m }]))
  const seen = { threadFetches: 0 }
  const Conversation = {
    findOne: (q) => chain(convos.get(q.externalThreadId) || null),
    findOneAndUpdate: async (q, update) => {
      const row = { _id: `c-${q.externalThreadId}`, ...(convos.get(q.externalThreadId) || {}), ...update.$set }
      convos.set(q.externalThreadId, row)
      return row
    },
  }
  const Message = {
    findOne: () => chain([...messages.values()].sort((a, b) => b.sentAt - a.sentAt)[0] || null),
    updateOne: async (q, update) => {
      const had = messages.has(q.externalMessageId)
      messages.set(q.externalMessageId, { ...(had ? messages.get(q.externalMessageId) : update.$setOnInsert), ...(update.$set || {}) })
      return had ? { upsertedCount: 0 } : { upsertedCount: 1, upsertedId: `m-${q.externalMessageId}` }
    },
  }
  const stub = () => ({ find: () => chain([]), findOne: () => chain(null), findById: () => chain(null), updateOne: async () => ({}) })
  const service = {
    getInbox: async () => ({ threads: [listRow()], accountUsername: 'seller' }),
    getThreadMessages: async () => { seen.threadFetches += 1; return threadMessages },
  }
  const restore = stubModules({
    '/models/Conversation': Conversation,
    '/models/Message': Message,
    '/models/Shop': stub(), '/models/Product': stub(), '/models/Listing': stub(), '/models/Order': stub(),
    '/models/Customer': stub(), '/models/SyncLog': stub(), '/models/InventoryLog': stub(), '/models/IgnoredListing': stub(),
    '/services/customerStats': { saveCustomerStats: async () => {} },
    '/marketplace/connection': { withShopToken: async (s, fn) => fn('tok') },
    '..': { key: 'ebay', capabilities: {}, hooks: {}, service },
  })
  const manager = freshRequire('marketplaces/ebay/app/manager.js')
  return { manager, convos, messages, seen, restore }
}

const OLD = new Date('2026-11-07T10:57:46.000Z')
const NEW = new Date('2026-11-08T07:06:26.000Z')
const listRow = () => ({
  externalThreadId: 'T1', replyable: true, status: 'open', customerName: 'buyer', unreadCount: 0,
  lastMessageAt: OLD, lastMessagePreview: 'Writing for the third time', listMarker: 'M-OLD',
  messages: [{ externalMessageId: 'M-OLD', text: 'Writing for the third time', direction: 'outbound', senderType: 'agent', sentAt: OLD }],
})
const thread = [
  { externalMessageId: 'M-OLD', text: 'Writing for the third time', direction: 'outbound', senderType: 'agent', sentAt: OLD },
  { externalMessageId: 'M-NEW', text: '', attachments: ['https://i.ebayimg.com/1.jpg'], direction: 'inbound', senderType: 'customer', sentAt: NEW },
]

test("eBay's lagging list: the inbox shows the thread's newer buyer message, and the next sync is quiet", async () => {
  const { manager, convos, messages, seen, restore } = load({ listRow, threadMessages: thread })
  try {
    const shop = { _id: 's1', name: 'Store', marketplace: 'ebay', accountUsername: 'seller' }
    const first = await manager.syncInboxForShop(shop)
    assert.equal(seen.threadFetches, 1)
    const row = convos.get('T1')
    assert.equal(row.lastMessageAt.getTime(), NEW.getTime(), "the list time is the buyer's newer message")
    assert.equal(row.lastMessagePreview, 'Photo')
    assert.equal(row.listMarker, 'M-OLD')
    assert.deepEqual(messages.get('M-NEW').attachments, ['https://i.ebayimg.com/1.jpg'])
    assert.equal(first.newInbound.length, 1)

    const second = await manager.syncInboxForShop(shop)
    assert.equal(seen.threadFetches, 1, 'an unchanged eBay list does not re-read the thread')
    assert.equal(second.updatedThreads, 0, 'nothing new: open pages are not told to reload')
    assert.equal(convos.get('T1').lastMessageAt.getTime(), NEW.getTime(), "eBay's older line does not take the list back")
    assert.equal(second.newInbound.length, 0)
  } finally { restore() }
})

test('a thread stored before the marker is read once, and late history is not news', async () => {
  const stored = [{ externalMessageId: 'M-OLD', text: 'Writing for the third time', direction: 'outbound', sentAt: OLD }]
  const { manager, convos, seen, restore } = load({ listRow, threadMessages: thread, stored })
  try {
    convos.set('T1', { _id: 'c-T1', lastMessageAt: NEW, lastMessagePreview: 'later', unreadCount: 0 })
    const shop = { _id: 's1', name: 'Store', marketplace: 'ebay', accountUsername: 'seller' }
    const first = await manager.syncInboxForShop(shop)
    assert.equal(seen.threadFetches, 1, 'no marker yet: the thread is read once')
    assert.equal(first.newInbound.length, 0, 'a message no newer than the list already showed is history')
    assert.equal(convos.get('T1').listMarker, 'M-OLD')
    await manager.syncInboxForShop(shop)
    assert.equal(seen.threadFetches, 1)
  } finally { restore() }
})

test("a new eBay notice is a notice, not a buyer waiting for a reply; old ones aren't news", async () => {
  const recent = new Date(Date.now() - 60 * 60 * 1000)
  let at = recent
  const noticeRow = () => ({
    externalThreadId: 'N1', replyable: false, status: 'open', customerName: 'eBay', unreadCount: 1, conversationType: 'FROM_EBAY',
    lastMessageAt: at, lastMessagePreview: 'Your funds are on hold', listMarker: String(at), messages: [],
  })
  const { manager, seen, restore } = load({ listRow: noticeRow, threadMessages: [] })
  try {
    const shop = { _id: 's1', name: 'Store', marketplace: 'ebay', accountUsername: 'seller' }
    const out = await manager.syncInboxForShop(shop)
    assert.equal(out.newInbound.length, 0)
    assert.deepEqual(out.newNotices.map((n) => n.title), ['Your funds are on hold'])
    assert.equal(seen.threadFetches, 0, 'notices are not read as member threads')
    assert.equal((await manager.syncInboxForShop(shop)).newNotices.length, 0, 'the same notice is not news twice')
  } finally { restore() }

  at = new Date('2026-01-01T00:00:00Z')
  const old = load({ listRow: noticeRow, threadMessages: [] })
  try {
    const out = await old.manager.syncInboxForShop({ _id: 's1', name: 'Store', marketplace: 'ebay', accountUsername: 'seller' })
    assert.equal(out.newNotices.length, 0, 'a first sync does not announce old notices')
  } finally { old.restore() }
})
