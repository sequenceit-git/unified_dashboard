/**
 * Inbox auto-reply. Connected shops are synced on a timer; a new buyer message gets an AI
 * answer when the shop switch (Shop.aiReplyEnabled) and the conversation switch
 * (Conversation.aiEnabled) are both on. Refunds, complaints and anything the shop data
 * cannot answer are handed to a person instead.
 */

const OpenAI = require('openai')
const Shop = require('../../../../models/Shop')
const Conversation = require('../../../../models/Conversation')
const Message = require('../../../../models/Message')
const Listing = require('../../../../models/Listing')
const marketplaceManager = require('../manager')
const { getAiConfig } = require('../../../../services/system/aiSettings')
const ADAPTER = require('../..')
const { messagePreview, newest } = require('../../inboxLatest')

const HANDOFF = 'HANDOFF'
const MAX_MESSAGE_AGE_MS = 24 * 60 * 60 * 1000

async function productList(shop) {
  const listings = await Listing.find({ shopId: shop._id })
    .populate('productId', 'title basePrice stock')
    .limit(40)
    .lean()
  return listings
    .filter((listing) => listing.productId)
    .map((listing) => {
      const product = listing.productId
      const price = listing.price ?? product.basePrice
      const stock = product.stock > 0 ? `${product.stock} in stock` : 'out of stock'
      return `- ${product.title}${price ? ` | $${price}` : ''} | ${stock}`
    })
    .join('\n')
}

function instructions(shop, products) {
  return [
    `You answer buyer messages for "${shop.name}", a ${ADAPTER.label} shop in the United States.`,
    "Reply in the buyer's language, politely and briefly (under 120 words), as plain text without markdown.",
    'Use only facts from the conversation and the product list. Never invent order status, tracking numbers, delivery dates or shop policies.',
    'Never promise refunds, returns, replacements, discounts or compensation, and never move the buyer off the marketplace.',
    `Reply with exactly ${HANDOFF} and nothing else when the buyer asks for a refund, return, cancellation or replacement; reports a damaged, wrong, missing or fake item; is upset; mentions a dispute, claim or legal action; or asks something the facts here cannot answer.`,
    'Sign off as the shop team. If the buyer asks whether they are talking to a bot, say it is an automated assistant and a person can follow up.',
    products ? `Products in this shop:\n${products}` : 'No product list is available.',
  ].join('\n')
}

async function writeReply(shop, history) {
  const { apiKey, model } = await getAiConfig({ purpose: 'inbox' })
  if (!apiKey) throw new Error('OpenAI API key is not configured. Add it in Settings > AI agent.')
  const transcript = history
    .filter((message) => message.text)
    .slice(-15)
    .map((message) => `${message.direction === 'inbound' ? 'Buyer' : 'Shop'}: ${message.text}`)
    .join('\n')
  const response = await new OpenAI({ apiKey }).responses.create({
    model,
    instructions: instructions(shop, await productList(shop)),
    input: `Conversation so far:\n${transcript}\n\nWrite the shop's next reply.`,
  })
  return (response.output_text || '').trim()
}

/** Saves marketplace messages we have not stored yet; they are history, never reply triggers. */
async function storeHistory(shop, convo, history) {
  for (const message of history) {
    if (!message.externalMessageId) continue
    // A notice's text and buttons are rewritten on every read (the cleaning can improve);
    // a buyer message is stored once, with its photos added when they turn up.
    const notice = convo.replyable === false
    const set = {
      ...(notice ? { text: message.text, links: message.links || [] } : {}),
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
    }
    await Message.updateOne(
      { shopId: shop._id, externalMessageId: message.externalMessageId },
      {
        $setOnInsert: {
          conversationId: convo._id,
          shopId: shop._id,
          direction: message.direction,
          senderType: message.senderType,
          ...(notice ? {} : { text: message.text }),
          externalMessageId: message.externalMessageId,
          sentAt: message.sentAt,
          deliveryStatus: 'delivered',
          aiHandled: true,
        },
        ...(Object.keys(set).length ? { $set: set } : {}),
      },
      { upsert: true },
    )
  }
  if (convo.replyable === false && history.some((message) => message.externalMessageId)) {
    // Earlier syncs stored a notice's title as its message (id `<conversation>-<time>`): the email replaces it.
    await Message.deleteMany({ conversationId: convo._id, externalMessageId: { $regex: `^${convo.externalThreadId}-\\d+$` } })
  }
  await showLatest(convo, history)
}

/** Moves the list's time and line to the thread's newest message when eBay's list lagged behind. */
async function showLatest(convo, history) {
  if (convo.replyable === false || !history.length) return
  const current = { at: convo.lastMessageAt, preview: convo.lastMessagePreview }
  const latest = newest(current, ...history.map((message) => ({ at: message.sentAt, preview: messagePreview(message) })))
  if (!latest || (convo.lastMessageAt && latest.at.getTime() <= new Date(convo.lastMessageAt).getTime())) return
  await Conversation.updateOne({ _id: convo._id }, { lastMessageAt: latest.at, lastMessagePreview: latest.preview })
  convo.lastMessageAt = latest.at
  convo.lastMessagePreview = latest.preview
}

/** Pulls recent marketplace messages into the thread; failures leave the stored thread as is. */
async function refreshThread(shop, convo, { markRead = false } = {}) {
  try {
    await storeHistory(shop, convo, await marketplaceManager.getThreadHistory(shop, convo, { markRead }))
  } catch (err) {
    console.warn(`[inbox] ${shop.name}: could not load thread ${convo.externalThreadId}: ${err.message}`)
  }
}

async function failConversation(convo, aiError, extra = {}) {
  await Conversation.updateOne({ _id: convo._id }, { aiError, ...extra })
}

async function replyToMessage(shop, conversationId, messageId) {
  const claimed = await Message.findOneAndUpdate(
    { _id: messageId, aiHandled: { $ne: true } },
    { aiHandled: true },
  )
  if (!claimed) return
  const convo = await Conversation.findById(conversationId)
  if (!convo || !convo.aiEnabled || convo.status !== 'open' || convo.replyable === false) return
  if (Date.now() - new Date(claimed.sentAt).getTime() > MAX_MESSAGE_AGE_MS) return
  if (!shop.accountUsername) {
    return failConversation(convo, 'Auto-reply is waiting until the inbox has messages from at least two buyers, so it can tell your messages from theirs.')
  }

  try {
    let history = []
    try {
      history = await marketplaceManager.getThreadHistory(shop, convo)
      await storeHistory(shop, convo, history)
    } catch (err) {
      console.warn(`[inbox] ${shop.name}: could not load thread ${convo.externalThreadId}: ${err.message}`)
    }
    if (!history.length) {
      history = await Message.find({ conversationId: convo._id }).sort({ sentAt: 1 }).limit(30).lean()
    }
    const last = history[history.length - 1]
    if (last && last.direction === 'outbound') return

    const text = await writeReply(shop, history)
    if (!text) throw new Error('The AI returned an empty reply.')
    if (text.toUpperCase().startsWith(HANDOFF)) {
      return failConversation(convo, 'The AI passed this conversation to a person.', { aiEnabled: false })
    }

    const sent = await marketplaceManager.sendReply(shop, convo, text)
    marketplaceManager.markThreadRead(shop, convo).catch(() => {})
    await Message.create({
      conversationId: convo._id,
      shopId: shop._id,
      direction: 'outbound',
      senderType: 'ai',
      text,
      ...(sent.externalMessageId ? { externalMessageId: sent.externalMessageId } : {}),
      deliveryStatus: 'delivered',
      sentAt: new Date(),
      aiHandled: true,
    })
    await Conversation.updateOne(
      { _id: convo._id },
      { lastMessageAt: new Date(), lastMessagePreview: text.slice(0, 100), unreadCount: 0, aiError: '' },
    )
  } catch (err) {
    console.warn(`[inbox] ${shop.name}: auto-reply failed for ${convo.externalThreadId}: ${err.message}`)
    await failConversation(convo, `Auto-reply failed: ${err.message}`)
  }
}

/** Syncs one shop's inbox, then answers its new buyer messages when the shop switch is on. */
async function syncAndReply(shop) {
  const { newInbound = [], newNotices = [], ...result } = await marketplaceManager.syncInboxForShop(shop)
  result.newMessages = newInbound.length
  result.newNotices = newNotices.map((notice) => notice.title)
  if (result.error || !newInbound.length) return result

  const current = await Shop.findById(shop._id)
  if (!current?.aiReplyEnabled) return result
  const latestByConversation = new Map()
  for (const item of newInbound) latestByConversation.set(String(item.conversationId), item.messageId)
  for (const [conversationId, messageId] of latestByConversation) {
    await replyToMessage(current, conversationId, messageId)
  }
  return result
}

module.exports = { syncAndReply, refreshThread }
