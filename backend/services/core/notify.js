/**
 * Seller alerts that need a person to act: low stock, new orders, new inbox
 * messages, listing review failures, shop sync/token problems, and finished
 * research. Routine successful syncs do not create notifications.
 */

const Notification = require('../../models/Notification')
const Product = require('../../models/Product')
const events = require('./events')

const registry = require('../../marketplaces')
const FAILED_RAW = new Set(['FAILED', 'FREEZE', 'PLATFORM_DEACTIVATED'])
const DRAFT_RAW = 'DRAFT'

function shopLabel(marketplace) {
  return registry.KEYS.includes(marketplace) ? registry.get(marketplace).label : 'Shop'
}

/** Link to a shop page: /<shop>/<section> (e.g. /tiktok/orders); without a shop the old path redirects. */
function shopPath(path, marketplace) {
  if (!registry.KEYS.includes(marketplace)) return path
  // A shop names some sections after its own API (eBay listings, Temu goods): follow its map.
  const section = path.replace(/^\//, '')
  const id = registry.get(marketplace).renamedSections?.[section] || section
  return `/${registry.urlId(marketplace)}/${id}`
}

async function raise({ type, shopId = null, refId = null, key, title, message = '', href = '' }) {
  if (!type || !key || !title) return null
  const existing = await Notification.findOne({ key, isRead: false })
  const doc = existing || new Notification({ type, shopId, refId, key })
  doc.type = type
  doc.shopId = shopId
  doc.refId = refId
  doc.title = title
  doc.message = message
  doc.href = href
  doc.isRead = false
  await doc.save()
  await events.publish({
    type: 'notification',
    shopId: shopId ? String(shopId) : null,
    notificationId: String(doc._id),
    kind: type,
  })
  return doc
}

async function resolve(key) {
  if (!key) return
  await Notification.updateMany({ key, isRead: false }, { isRead: true })
}

function shopRef(shop) {
  if (!shop) return { shopId: null, marketplace: undefined }
  if (shop.marketplace || shop.name) return { shopId: shop._id || null, marketplace: shop.marketplace }
  return { shopId: shop._id || shop, marketplace: undefined }
}

function listingNeedsAttention(status, raw) {
  return status === 'error' || FAILED_RAW.has(raw) || raw === DRAFT_RAW
}

function listingAlertTitle(raw, { sentBackToDraft } = {}) {
  if (raw === 'FREEZE') return 'TikTok listing was frozen'
  if (raw === 'PLATFORM_DEACTIVATED') return 'TikTok listing was suspended'
  if (raw === 'FAILED') return 'TikTok listing was rejected'
  if (raw === DRAFT_RAW || sentBackToDraft) return 'TikTok listing is a draft'
  return 'Listing needs attention'
}

function listingAlertReason(listing, raw, { sentBackToDraft } = {}) {
  if (listing.syncError) return listing.syncError
  if (raw === 'FREEZE') return 'TikTok Shop froze this listing.'
  if (raw === 'PLATFORM_DEACTIVATED') return 'TikTok Shop suspended this listing.'
  if (raw === 'FAILED') return 'TikTok Shop rejected this product in review.'
  if (sentBackToDraft || raw === DRAFT_RAW) return 'TikTok Shop sent this listing back to Draft. It is not in review.'
  return 'This listing failed shop review.'
}

/**
 * Notify when stock first drops to the threshold on a shop. `stock` is that
 * shop's quantity when known; otherwise the catalog product stock is used.
 */
async function stockChanged(product, shop, { was, stock } = {}) {
  if (!product?._id) return
  const { shopId, marketplace } = shopRef(shop)
  const key = shopId ? `low_stock:${product._id}:${shopId}` : `low_stock:${product._id}`
  const count = Number(stock != null ? stock : product.stock)
  const threshold = Number(product.lowStockThreshold ?? 5)
  if (!Number.isFinite(count) || count > threshold) {
    await resolve(key)
    if (shopId) await resolve(`low_stock:${product._id}`)
    return
  }
  if (was == null && product.source === 'marketplace_sync') return
  if (was != null && Number(was) <= threshold) return
  await raise({
    type: 'low_stock',
    shopId,
    refId: product._id,
    key,
    title: count <= 0 ? 'Out of stock' : 'Low stock',
    message: `${product.title || product.sku || 'A product'} is at ${count} unit${count === 1 ? '' : 's'}${marketplace ? ` on ${shopLabel(marketplace)}` : ''}.`,
    href: shopPath('/inventory', marketplace),
  })
}

/** Raises or clears a low-stock alert on every shop listing for this product. */
async function stockChangedOnShops(product, { was, stock } = {}) {
  if (!product?._id) return
  const Listing = require('../../models/Listing')
  const listings = await Listing.find({ productId: product._id }).populate('shopId', 'name marketplace')
  // The shops' "SKU differs" stock checks must re-read the marketplace after this change.
  await require('./stockCheckCache').clearStockCheck(listings.map((listing) => listing.shopId?._id)).catch(() => {})
  if (!listings.length) {
    await stockChanged(product, null, { was, stock })
    return
  }
  for (const listing of listings) {
    await stockChanged(product, listing.shopId, { was, stock: stock != null ? stock : listing.stock })
  }
}

/**
 * Alert when a listing is rejected, frozen, suspended, or sent back to Draft.
 * Staying in Draft/Failed does not clear the unread alert. First-time marketplace
 * imports of already-draft products are skipped so old drafts do not flood the bell.
 */
async function listingStatusChanged(listing, shop, { wasStatus, wasRaw, imported } = {}) {
  if (!listing?._id || !shop) return
  const key = `listing_failed:${listing._id}`
  const raw = listing.marketplaceStatus
  const sentBackToDraft = wasRaw === 'PENDING' && raw === DRAFT_RAW
  const importedDraft = imported && !wasRaw && raw === DRAFT_RAW
  const nowAlert = !importedDraft && listingNeedsAttention(listing.status, raw)
  const wasAlert = listingNeedsAttention(wasStatus, wasRaw)
  if (!nowAlert) return resolve(key)
  const product = await Product.findById(listing.productId).select('title sku').lean()
  const name = product?.title || product?.sku || 'A listing'
  const reason = listingAlertReason(listing, raw, { sentBackToDraft })
  const message = `${name}: ${reason}`
  if (wasAlert && raw === wasRaw && !sentBackToDraft) {
    const seen = await Notification.findOne({ key })
    if (seen?.isRead) return
    if (seen && seen.message === message) return
  }
  await raise({
    type: 'listing_failed',
    shopId: shop._id,
    refId: listing.productId,
    key,
    title: listingAlertTitle(raw, { sentBackToDraft }),
    message,
    href: shopPath('/products', shop.marketplace),
  })
}

async function fromSync(kind, shop, result = {}) {
  if (!shop?._id) return
  const error = result.error || (kind === 'full' && (result.orders?.error || result.listings?.error)) || ''
  const failKey = `sync_failed:${shop._id}:${kind === 'full' ? 'full' : kind}`
  if (error) {
    await raise({
      type: 'sync_failed',
      shopId: shop._id,
      key: failKey,
      title: `${shopLabel(shop.marketplace)} sync failed`,
      message: `${kind} could not update: ${String(error).slice(0, 180)}`,
      href: shopPath(kind === 'inbox' ? '/inbox' : kind === 'orders' ? '/orders' : '/products', shop.marketplace),
    })
    return
  }
  await resolve(failKey)
  await resolve(`token:${shop._id}`)

  const created = Number(result.created || result.orders?.created || 0)
  if ((kind === 'orders' || kind === 'full') && created > 0) {
    await raise({
      type: 'new_order',
      shopId: shop._id,
      key: `new_order:${shop._id}:${new Date().toISOString().slice(0, 10)}`,
      title: created === 1 ? `New ${shopLabel(shop.marketplace)} order` : `${created} new ${shopLabel(shop.marketplace)} orders`,
      message: created === 1 ? 'A new order is waiting to be fulfilled.' : `${created} new orders are waiting to be fulfilled.`,
      href: shopPath('/orders', shop.marketplace),
    })
  }

  const newMessages = Number(result.newMessages || 0)
  if (kind === 'inbox' && newMessages > 0) {
    await raise({
      type: 'new_message',
      shopId: shop._id,
      key: `new_message:${shop._id}:${new Date().toISOString().slice(0, 10)}`,
      title: newMessages === 1 ? `New ${shopLabel(shop.marketplace)} message` : `${newMessages} new ${shopLabel(shop.marketplace)} messages`,
      message: 'A buyer is waiting for a reply in Inbox.',
      href: shopPath('/inbox', shop.marketplace),
    })
  }

  // The marketplace's own notices (eBay: account, orders, payments, returns): what they say.
  const notices = (result.newNotices || result.inbox?.newNotices || []).filter(Boolean)
  if ((kind === 'inbox' || kind === 'full') && notices.length) {
    const label = shopLabel(shop.marketplace)
    await raise({
      type: 'marketplace_notice',
      shopId: shop._id,
      key: `marketplace_notice:${shop._id}:${new Date().toISOString().slice(0, 10)}`,
      title: notices.length === 1 ? `${label}: ${String(notices[0]).slice(0, 90)}` : `${notices.length} new ${label} notices`,
      message: notices.length === 1 ? `New notice from ${label}.` : notices.slice(0, 3).map((title) => String(title).slice(0, 60)).join(' · '),
      href: `${shopPath('/inbox', shop.marketplace)}?type=notices`,
    })
  }
}

async function tokenFailed(shop, reason) {
  if (!shop?._id) return
  await raise({
    type: 'token_expiring',
    shopId: shop._id,
    key: `token:${shop._id}`,
    title: `${shopLabel(shop.marketplace)} needs reconnecting`,
    message: reason || 'The shop login expired. Connect the shop again from Settings.',
    href: '/settings',
  })
}

async function reportFinished(report, { ok, count = 0, error = '' } = {}) {
  if (!report?._id) return
  await raise({
    type: 'report_ready',
    key: `report:${report._id}`,
    refId: report._id,
    title: ok ? 'Market research is ready' : 'Market research failed',
    message: ok
      ? `${count} opportunit${count === 1 ? 'y' : 'ies'} are ready to review.`
      : String(error || 'The research run did not finish.').slice(0, 180),
    href: '/market-research',
  })
}

module.exports = {
  shopPath,
  raise,
  resolve,
  stockChanged,
  stockChangedOnShops,
  listingStatusChanged,
  fromSync,
  tokenFailed,
  reportFinished,
}
