const express = require('express')
const { conversationQuery, conversationCounts, threadOrder } = require('../services/inboxQuery')
const { requireAuth, loadAccess, requireMainRoute, shopFilter, limitToSection } = require('../../../../middleware/auth')
const { paging, paged } = require('../../../../utils/query')
const Conversation = require('../../../../models/Conversation')
const Message = require('../../../../models/Message')
const MessageTemplate = require('../../../../models/MessageTemplate')
const Shop = require('../../../../models/Shop')
const marketplaceManager = require('../manager')
const { refreshThread } = require('../services/inbox')
const syncQueue = require('../../../../services/core/syncQueue')
const cache = require('../../../../services/core/cache')
const { onlyShop, belongsToShop } = require('../../../../middleware/shopScope')

/** /api/<shop>/inbox for one shop (its key is fixed by the URL). */
function inboxRoutes(shopKey) {
  const router = express.Router()
  router.param('id', belongsToShop(() => require('../../../../models/Conversation'), shopKey, 'Conversation'))
  router.use(requireAuth, loadAccess, onlyShop(shopKey), requireMainRoute('inbox'), limitToSection('messages'))

  // GET /api/<shop>/inbox/conversations?shopId=&status=&page=&limit=
  router.get('/conversations', async (req, res) => {
    try {
      const filter = { ...shopFilter(req, Conversation) }
      if (req.query.shopId) {
        if (req.user.role === 'sub_admin' && !req.allowedShopIds.some((id) => String(id) === req.query.shopId)) {
          return res.status(403).json({ error: 'You do not have access to this shop' })
        }
        filter.shopId = req.query.shopId
      }
      const { filter: wanted, sort } = conversationQuery(req.query)
      Object.assign(filter, wanted)
      const pg = paging(req)
      const out = await paged(Conversation, filter, pg, sort)
      res.json(out)
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // GET /api/<shop>/inbox/conversations/counts?shopId=&status= — each filter pill's number
  router.get('/conversations/counts', async (req, res) => {
    try {
      const base = { ...shopFilter(req, Conversation) }
      if (req.query.shopId) {
        if (req.user.role === 'sub_admin' && !req.allowedShopIds.some((id) => String(id) === req.query.shopId)) {
          return res.status(403).json({ error: 'You do not have access to this shop' })
        }
        base.shopId = req.query.shopId
      }
      res.json(await conversationCounts((filter) => Conversation.countDocuments({ ...base, ...filter }), req.query.status))
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // GET /api/<shop>/inbox/conversations/:id — thread + messages
  router.get('/conversations/:id', async (req, res) => {
    try {
      const convo = await Conversation.findOne({ _id: req.params.id, ...shopFilter(req, Conversation) })
        .populate('customerId', 'name email')
        // The order the conversation is about: its items make the item card on top of the thread.
        .populate('orderId', 'externalOrderId status items totals placedAt')
      if (!convo) return res.status(404).json({ error: 'Not found' })
      // A notice needs its email until one from eBay is stored (older syncs kept only the title,
      // under the id `<conversation>-<time>`).
      const needsBody = convo.replyable === false && !(await Message.exists({
        conversationId: convo._id,
        externalMessageId: { $not: new RegExp(`^${String(convo.externalThreadId).replace(/[^\w]/g, '')}-\\d+$`) },
      }))
      // Opening a thread fetches its latest messages, at most once a minute per thread.
      const shop = await Shop.findById(convo.shopId)
      let fetchedHistory = false
      if (convo.externalThreadId && (convo.replyable !== false || needsBody)
        && (needsBody || await cache.claim(`thread:${convo._id}`, 60))) {
        if (shop?.status === 'connected') {
          await refreshThread(shop, convo, { markRead: convo.replyable !== false })
          fetchedHistory = convo.replyable !== false
        }
      }
      if (convo.unreadCount > 0 && convo.replyable !== false) {
        if (!fetchedHistory && shop?.status === 'connected' && convo.externalThreadId) {
          marketplaceManager.markThreadRead(shop, convo).catch(() => {})
        }
        convo.unreadCount = 0
        await convo.save().catch(() => {})
      }
      const messages = await Message.find({ conversationId: convo._id }).sort({ sentAt: 1 }).limit(200)
      const order = await threadOrder(convo).catch(() => null)
      res.json({ ...convo.toObject(), order, messages })
    } catch (err) {
      res.status(400).json({ error: err.message })
    }
  })

  // POST /api/<shop>/inbox/conversations/:id/messages — send reply to customer
  router.post('/conversations/:id/messages', async (req, res) => {
    try {
      const convo = await Conversation.findOne({ _id: req.params.id, ...shopFilter(req, Conversation) })
      if (!convo) return res.status(404).json({ error: 'Not found' })
      if (!req.body.text) return res.status(400).json({ error: 'text required' })

      const shop = await Shop.findById(convo.shopId)
      if (!shop) return res.status(404).json({ error: 'Shop not found' })
      let sent
      try {
        sent = await marketplaceManager.sendReply(shop, convo, req.body.text)
      } catch (err) {
        return res.status(502).json({ error: `Not sent: ${err.message}` })
      }

      const msg = await Message.create({
        conversationId: convo._id,
        shopId: convo.shopId,
        direction: 'outbound',
        senderType: 'agent',
        senderUserId: req.user.id,
        text: req.body.text,
        ...(sent.externalMessageId ? { externalMessageId: sent.externalMessageId } : {}),
        deliveryStatus: 'delivered',
        sentAt: new Date(),
        aiHandled: true,
      })

      convo.lastMessageAt = new Date()
      convo.lastMessagePreview = req.body.text.slice(0, 100)
      convo.unreadCount = 0
      await convo.save()
      marketplaceManager.markThreadRead(shop, convo).catch(() => {})

      res.status(201).json(msg)
    } catch (err) {
      res.status(400).json({ error: err.message })
    }
  })

  // POST /api/<shop>/inbox/sync — sync conversations from connected marketplace shops
  router.post('/sync', async (req, res) => {
    try {
      const filter = { status: 'connected' }
      if (req.user.role === 'sub_admin') filter._id = { $in: req.allowedShopIds }
      const marketplace = 'ebay'
      if (marketplace) filter.marketplace = marketplace
      const shops = await Shop.find(filter).select('name marketplace')
      const results = await Promise.all(shops.map(async (shop) => ({
        shopName: shop.name,
        marketplace: shop.marketplace,
        ...(await syncQueue.enqueue('inbox', shop._id, { wait: true })),
      })))
      res.json({ success: results.every((item) => !item.error), results })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // PATCH /api/<shop>/inbox/conversations/:id — { status, aiEnabled }
  router.patch('/conversations/:id', async (req, res) => {
    try {
      const { status, aiEnabled } = req.body
      const doc = await Conversation.findOneAndUpdate(
        { _id: req.params.id, ...shopFilter(req, Conversation) },
        {
          ...(status ? { status } : {}),
          ...(aiEnabled !== undefined ? { aiEnabled: Boolean(aiEnabled), aiError: '' } : {}),
        },
        { new: true, runValidators: true },
      )
      if (!doc) return res.status(404).json({ error: 'Not found' })
      res.json(doc)
    } catch (err) {
      res.status(400).json({ error: err.message })
    }
  })

  // GET /api/<shop>/inbox/templates?shopId=
  router.get('/templates', async (req, res) => {
    try {
      const or = [{ shopId: null }]
      const shopId = req.query.shopId || null
      if (req.user.role === 'sub_admin' && shopId && !req.allowedShopIds.some((id) => String(id) === shopId)) {
        return res.status(403).json({ error: 'You do not have access to this shop' })
      }
      if (shopId) or.push({ shopId })
      res.json(await MessageTemplate.find({ $or: or }).sort({ createdAt: -1 }))
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // POST /api/<shop>/inbox/templates
  router.post('/templates', async (req, res) => {
    try {
      const body = { ...req.body, createdBy: req.user.id }
      if (req.user.role === 'sub_admin') {
        if (body.shopId && !req.allowedShopIds.some((id) => String(id) === body.shopId)) {
          return res.status(403).json({ error: 'You do not have access to this shop' })
        }
        body.shopId = body.shopId || req.allowedShopIds[0]
      }
      res.status(201).json(await MessageTemplate.create(body))
    } catch (err) {
      res.status(400).json({ error: err.message })
    }
  })
  return router
}

module.exports = inboxRoutes
