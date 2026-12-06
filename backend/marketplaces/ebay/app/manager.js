
const profiles = require('../../../services/marketplace/profiles')
const config = require('../../../config/marketplaces')
const Order = require('../../../models/Order')
const Customer = require('../../../models/Customer')
const SyncLog = require('../../../models/SyncLog')
const Shop = require('../../../models/Shop')
const Product = require('../../../models/Product')
const { listingUrl } = require('../..')
const Listing = require('../../../models/Listing')
const InventoryLog = require('../../../models/InventoryLog')
const IgnoredListing = require('../../../models/IgnoredListing')
const Conversation = require('../../../models/Conversation')
const Message = require('../../../models/Message')
const { saveCustomerStats } = require('./services/customerStats')
const { messagePreview, newest, threadChanged } = require('../inboxLatest')

const NOTICE_NEWS_MS = 3 * 24 * 60 * 60 * 1000

const ADDRESS_FIELDS = ['name', 'street', 'street2', 'city', 'state', 'zip', 'country']

/**
 * The order's new ship-to, or null to keep it. eBay's ship-to is the truth: a different one
 * (a corrected or changed address, or one first stored from the buyer's account) replaces the
 * stored address whole. An incomplete one only fills empty fields.
 */
function shipToUpdate(prev = {}, incoming = {}) {
  const clean = Object.fromEntries(ADDRESS_FIELDS.map((field) => [field, String(incoming[field] || '').trim()]))
  if (clean.street && clean.city) {
    const same = ADDRESS_FIELDS.every((field) => String(prev[field] || '').trim() === clean[field])
    return same ? null : clean
  }
  const filled = { ...prev }
  let changed = false
  for (const field of ADDRESS_FIELDS) {
    if (!prev[field] && clean[field]) { filled[field] = clean[field]; changed = true }
  }
  return changed ? filled : null
}
const { newSku, isMachineSku, skuPrefix } = require('../../../utils/sku')
const { productKey, listingAliases, ignoreTokens } = require('../../../services/marketplace/listingKeys')
const ADAPTER = require('..')
const HOOKS = ADAPTER.hooks || {}
const CAPS = ADAPTER.capabilities || {}
const SERVICE = ADAPTER.service

/** Connecting to the shop (OAuth, tokens, access checks) stays shared: services/marketplace. */
const connection = () => require('../../../services/marketplace/connection')

/** This shop's sync and listing logic: orders, listings, stock, inbox, publishing. */
class Manager {
  freshToken(shop, options) {
    return connection().freshToken(shop, options)
  }

  withShopToken(shop, fn) {
    return connection().withShopToken(shop, fn)
  }

  messageAccessError(shop, err) {
    return connection().messageAccessError(shop, err)
  }

  checkShopAccess(shop) {
    return connection().checkShopAccess(shop)
  }

  /**
   * Publishes a product listing to the respective marketplace API
   */
  async publishListing(shop, product, options = {}) {
    const service = SERVICE
    const rawImages = options.images?.length ? options.images : (product.images || [])
    const hooks = HOOKS
    const images = this.publicImageUrls(rawImages)
    const nextOptions = { ...options, images, shop }
    if (Array.isArray(options.variants) && options.variants.length > 0) {
      nextOptions.variants = hooks.listingVariants(this, options.variants)
    }
    try {
      return await this.withShopToken(shop, (token) => service.createListing(token, product, nextOptions))
    } catch (err) {
      if (err.notConnected) {
        throw new Error(`Shop "${shop.name}" is not connected. Connect it again from Settings.`)
      }
      throw err
    }
  }

  /** Marketplaces fetch images themselves, so uploaded files need the site's public address. */
  publicImageUrls(images = []) {
    const base = (process.env.PUBLIC_URL || (process.env.CLIENT_URL || '').split(',')[0] || '').trim().replace(/\/$/, '')
    return images
      .map((url) => String(url || '').trim())
      .filter(Boolean)
      .map((url) => (url.startsWith('/') && base ? `${base}${url}` : url))
      .filter((url) => /^https?:\/\//i.test(url))
  }

  /**
   * Pushes stock updates to a connected marketplace
   */
  async pushStock(shop, { sku, quantity, externalListingId, variants, variantSku, variantStock, syncAllVariants }) {
    const service = SERVICE
    return this.withShopToken(shop, (token) => service.updateStock(token, sku, quantity, {
      shop,
      externalListingId,
      variants,
      variantSku,
      variantStock,
      syncAllVariants,
    }))
  }

  /**
   * Pushes shipping fulfillment & tracking number to eBay
   */
  async pushShipping(order, { carrier, trackingNumber }) {
    const shop = await Shop.findById(order.shopId)
    if (!shop || shop.status !== 'connected') {
      return { pushed: false, note: 'Shop not connected or credentials not present' }
    }

    const service = SERVICE
    if (typeof service.createShippingFulfillment !== 'function') {
      return { pushed: false, note: `${shop.marketplace} shipping push is not available` }
    }

    await this.withShopToken(shop, async (token) => {
      let lineItems = (order.items || [])
        .filter((item) => item.lineItemId)
        .map((item) => ({ lineItemId: item.lineItemId, quantity: item.quantity, externalListingId: item.externalListingId }))
      const hooks = HOOKS
      lineItems = await hooks.shippingLineItems(service, token, order, lineItems)
      return service.createShippingFulfillment(token, order.externalOrderId, { carrier, trackingNumber, lineItems, shop })
    })
    return { pushed: true }
  }

  /**
   * Synchronizes and imports orders from a marketplace store
   */
  async syncOrdersForShop(shop) {
    const syncLog = await SyncLog.create({
      shopId: shop._id,
      type: 'orders',
      status: 'success',
      startedAt: new Date(),
    })

    const token = shop._id ? await this.freshToken(shop) : shop.auth?.accessTokenEnc || ''
    if (!token) {
      syncLog.status = 'partial'
      syncLog.finishedAt = new Date()
      syncLog.error = { message: 'Shop does not have an active access token; skipping live sync.' }
      await syncLog.save()
      return { synced: 0, reason: 'No active access token' }
    }

    let rawOrders = []
    const syncStartedAt = new Date()
    let ordersComplete = true
    try {
      const service = SERVICE
      let updatedCount = 0
      const orderHooks = HOOKS
      ;({ rawOrders, complete: ordersComplete } = await orderHooks.fetchOrders(this, shop, token, service))

      let createdCount = 0
      let failedCount = 0
      const touchedCustomerIds = []
      const itemHooks = HOOKS
      const appToken = await itemHooks.orderAppToken(service)

      for (const ord of rawOrders) {
        try {
        let customer = null
        const rawBuyer = ord.buyer?.username || ord.buyer?.name
        const buyerUsername = rawBuyer && !['eBay Customer', 'TikTok Shop customer', 'Temu customer'].includes(rawBuyer) ? rawBuyer : ''
        if (buyerUsername) {
          customer = await Customer.findOne({
            $or: [
              { 'identities.externalBuyerId': buyerUsername },
              { 'identities.username': buyerUsername },
            ],
          })
          if (!customer) {
            customer = await Customer.create({
              name: ord.buyer.name || buyerUsername,
              email: ord.buyer.email || undefined,
              phone: ord.buyer.phone || undefined,
              address: ord.shippingAddress,
              addresses: ord.shippingAddress?.city ? [ord.shippingAddress] : [],
              identities: [
                {
                  shopId: shop._id,
                  marketplace: shop.marketplace,
                  externalBuyerId: buyerUsername,
                  username: buyerUsername,
                },
              ],
            })
          } else {
            let changed = false
            if (ord.buyer.name && ord.buyer.name !== buyerUsername && customer.name === buyerUsername) {
              customer.name = ord.buyer.name
              changed = true
            }
            if (!customer.phone && ord.buyer.phone) {
              customer.phone = ord.buyer.phone
              changed = true
            }
            if ((!customer.email || !customer.email.includes('@')) && ord.buyer.email) {
              customer.email = ord.buyer.email
              changed = true
            }
            if (!customer.address?.city && ord.shippingAddress?.city) {
              customer.address = ord.shippingAddress
              customer.addresses = [ord.shippingAddress]
              changed = true
            }
            const hasId = (customer.identities || []).some(
              (i) => i.shopId?.toString() === shop._id.toString() && (i.externalBuyerId === buyerUsername || i.username === buyerUsername),
            )
            if (!hasId) {
              customer.identities = customer.identities || []
              customer.identities.push({
                shopId: shop._id,
                marketplace: shop.marketplace,
                externalBuyerId: buyerUsername,
                username: buyerUsername,
              })
              changed = true
            }
            if (changed) {
              await customer.save()
            }
          }
          if (customer?._id) touchedCustomerIds.push(customer._id)
        }

        // Ensure catalog products and listings exist for ordered items
        for (const item of ord.items || []) {
          if (!item.sku && !item.externalListingId) continue

          let prod = null

          // 1. If listing already exists on this shop, reuse its existing product
          if (item.externalListingId) {
            let existingListing = await Listing.findOne({ shopId: shop._id, externalListingId: item.externalListingId })
            if (existingListing?.productId) {
              prod = await Product.findById(existingListing.productId)
            }
          }

          // 2. If still not found, check product collection by normalized SKU, variants, and aliases
          if (!prod) {
            const candidates = [
              item.sku,
              item.rawSku,
              item.externalListingId,
              item.externalListingId ? `EBAY-${item.externalListingId}` : null,
              item.externalListingId ? `TTS-${item.externalListingId}` : null,
            ].filter(Boolean)
            prod = await Product.findOne({ marketplace: 'ebay', $or: [{ sku: { $in: candidates } }, { 'variants.sku': { $in: candidates } }] })
          }

          let itemImages = []
          if (!prod || !prod.images || prod.images.length === 0) {
            const tokenToUse = appToken || token
            itemImages.push(...await itemHooks.orderItemImages(service, { appToken: tokenToUse, token }, item))
            if (!itemImages.length && item.image) {
              itemImages.push(item.image)
            }
          }

          if (!prod) {
            const prefix = skuPrefix(shop.marketplace)
            prod = await Product.create({
              marketplace: 'ebay',
              sku: item.sku || (item.externalListingId ? `${prefix}-${item.externalListingId}` : newSku(shop.marketplace)),
              title: item.title || `Item ${item.sku || item.externalListingId}`,
              category: 'General',
              brand: shop.name || 'Store item',
              images: itemImages,
              basePrice: item.unitPrice || undefined,
              stock: 0,
              status: 'active',
              source: 'marketplace_sync',
            })
          } else if (itemImages.length > 0 && (!prod.images || prod.images.length === 0)) {
            prod.images = itemImages
            await prod.save()
          }
          item.productId = prod._id

          // Links the product to its listing; check (productId, shopId) first to avoid E11000 on relists
          if (item.externalListingId) {
            const existingForProd = await Listing.findOne({ productId: prod._id, shopId: shop._id })
            if (!existingForProd) {
              await Listing.updateOne(
                { shopId: shop._id, externalListingId: item.externalListingId },
                {
                  $setOnInsert: {
                    productId: prod._id,
                    shopId: shop._id,
                    marketplace: shop.marketplace,
                    externalListingId: item.externalListingId,
                    price: item.unitPrice || prod.basePrice,
                    status: 'pending',
                  },
                },
                { upsert: true },
              )
            } else if (!existingForProd.externalListingId) {
              existingForProd.externalListingId = item.externalListingId
              await existingForProd.save()
            }
          }
        }

        const existing = await Order.findOne({ shopId: shop._id, externalOrderId: ord.externalOrderId })
        if (existing) {
          // Never resurrect cancelled/refunded orders (except cancelled -> refunded), never regress
          // delivered back to shipped, and never regress shipped/delivered back to paid/pending/processing.
          const keepTerminal =
            (existing.status === 'refunded') ||
            (existing.status === 'cancelled' && ord.status !== 'refunded')
          const keepDelivered = existing.status === 'delivered' && ord.status === 'shipped'
          const keepForward = ['shipped', 'delivered'].includes(existing.status) && ['paid', 'pending', 'processing'].includes(ord.status)
          if (keepTerminal || keepDelivered || keepForward) {
            // Keep the terminal or further-progressed status we already have.
          } else {
            existing.status = ord.status
          }
          if (!existing.customerId && customer?._id) existing.customerId = customer._id
          if (ord.buyer?.name && (!existing.buyer?.name || ['eBay Customer', 'TikTok Shop customer', 'Temu customer'].includes(existing.buyer.name))) {
            existing.buyer = { ...existing.buyer, name: ord.buyer.name }
          }
          if (ord.buyer?.username && !existing.buyer?.username) {
            existing.buyer = { ...existing.buyer, username: ord.buyer.username }
          }
          if (ord.buyer?.phone && !existing.buyer?.phone) {
            existing.buyer = { ...existing.buyer, phone: ord.buyer.phone }
          }
          if (ord.buyer?.email && (!existing.buyer?.email || !existing.buyer?.email.includes('@'))) {
            existing.buyer = { ...existing.buyer, email: ord.buyer.email }
          }
          // Orders imported before line-item IDs were stored get them now.
          if ((ord.items || []).length === existing.items.length) {
            existing.items.forEach((item, i) => {
              if (!item.lineItemId && ord.items[i]?.lineItemId) item.lineItemId = ord.items[i].lineItemId
              if (!item.externalListingId && ord.items[i]?.externalListingId) item.externalListingId = ord.items[i].externalListingId
            })
          }
          // Totals the marketplace filled in later (Temu reports amounts separately).
          if (!Number(existing.totals?.total) && Number(ord.totals?.total)) {
            existing.totals = { ...(existing.totals?.toObject?.() || existing.totals), ...ord.totals }
            if ((ord.items || []).length === existing.items.length) {
              existing.items.forEach((item, i) => {
                if (!item.unitPrice && ord.items[i]?.unitPrice) item.unitPrice = ord.items[i].unitPrice
              })
            }
          }
          if (ord.shippingAddress) {
            const prevAddr = existing.shippingAddress?.toObject?.() || existing.shippingAddress || {}
            const next = shipToUpdate(prevAddr, ord.shippingAddress)
            if (next) existing.shippingAddress = next
          }
          if (ord.shipping) {
            const prev = existing.shipping?.toObject?.() || existing.shipping || {}
            existing.shipping = ord.shipping.trackingVerified
              // The marketplace's own shipment record replaces whatever was stored before.
              ? {
                  ...prev,
                  carrier: ord.shipping.carrier || prev.carrier,
                  trackingNumber: ord.shipping.trackingNumber,
                  shippedAt: ord.shipping.shippedAt || prev.shippedAt,
                  deliveredAt: ord.shipping.deliveredAt || prev.deliveredAt,
                  shipBy: ord.shipping.shipBy || prev.shipBy,
                  trackingVerified: true,
                }
              : {
                  ...prev,
                  carrier: ord.shipping.carrier || prev.carrier,
                  trackingNumber: prev.trackingNumber || ord.shipping.trackingNumber,
                  shippedAt: prev.shippedAt || ord.shipping.shippedAt,
                  deliveredAt: ord.shipping.deliveredAt || prev.deliveredAt,
                  shipBy: ord.shipping.shipBy || prev.shipBy,
                }
          }
          if (Array.isArray(ord.returns) && ord.returns.length > 0) {
            existing.returns = ord.returns
          }
          await existing.save()
          updatedCount++
        } else {
          const newOrder = await Order.create({
            ...ord,
            shopId: shop._id,
            marketplace: shop.marketplace,
            customerId: customer?._id || null,
          })
          createdCount++

          // Deduct stock for newly imported order. Not for orders that arrive already cancelled or
          // refunded, and not for eBay sales the last listing sync already counted (eBay's own
          // stock fell when the item sold, and listing sync copies that number).
          for (const item of ord.items || []) {
            if (['cancelled', 'refunded'].includes(ord.status)) break
            if (item.productId && item.quantity > 0) {
              try {
                const own = await Listing.findOne({ shopId: shop._id, productId: item.productId }).select('lastSyncedAt stock').lean()
                if (Number.isFinite(own?.stock) && own?.lastSyncedAt && ord.placedAt && new Date(own.lastSyncedAt) > new Date(ord.placedAt)) continue
                const prod = await Product.findById(item.productId)
                if (prod && prod.stock > 0) {
                  const stockBefore = prod.stock
                  const stockAfter = Math.max(0, prod.stock - item.quantity)
                  const variants = Array.isArray(prod.variants) ? prod.variants.map((v) => (v.toObject ? v.toObject() : { ...v })) : []
                  const variantIdx = variants.findIndex((v) => (
                    (item.skuId && String(v.externalSkuId || '') === String(item.skuId))
                    || (item.sku && v.sku === item.sku)
                    || (item.rawSku && v.sku === item.rawSku)
                  ))
                  if (variantIdx !== -1) {
                    variants[variantIdx].stock = Math.max(0, Number(variants[variantIdx].stock || 0) - item.quantity)
                  }
                  await Product.findByIdAndUpdate(item.productId, {
                    $set: { stock: stockAfter, ...(variantIdx !== -1 ? { variants } : {}) },
                  })
                  // This shop's own stock fell by the sold quantity; its next listing sync then sees
                  // no change. The other shops are brought down by propagateStock below.
                  if (own) {
                    const baseStock = Number.isFinite(own.stock) ? own.stock : stockBefore
                    const shopStock = Math.max(0, baseStock - item.quantity)
                    await Listing.updateOne(
                      { shopId: shop._id, productId: item.productId },
                      { $set: { stock: shopStock, ...(shopStock === 0 ? { status: 'out_of_stock' } : {}) } },
                    )
                  }
                  await InventoryLog.create({
                    productId: item.productId,
                    ...(variantIdx !== -1 ? { variantSku: variants[variantIdx].sku } : {}),
                    shopId: shop._id,
                    stockBefore,
                    stockAfter,
                    change: -item.quantity,
                    reason: 'sale',
                    refId: newOrder._id,
                  })
                }
              } catch (logErr) {
                console.warn('[syncOrders] Failed to deduct stock for order item:', logErr.message)
              }
            }
          }
        }
        } catch (ordErr) {
          failedCount++
          console.warn(`[syncOrders] ${shop.name} order ${ord.externalOrderId || '?'} failed:`, ordErr.message)
        }
      }

      await saveCustomerStats(touchedCustomerIds)

      await Shop.updateOne({ _id: shop._id }, {
        lastSyncAt: new Date(),
        ...(ordersComplete ? { ordersSyncedAt: syncStartedAt } : {}),
      })

      syncLog.status = failedCount > 0 ? 'partial' : 'success'
      syncLog.stats = {
        fetched: rawOrders.length,
        created: createdCount,
        updated: updatedCount,
        failed: failedCount,
      }
      syncLog.finishedAt = new Date()
      await syncLog.save()

      return {
        synced: rawOrders.length,
        created: createdCount,
        updated: updatedCount,
        failed: failedCount,
      }
    } catch (err) {
      syncLog.status = 'failed'
      syncLog.finishedAt = new Date()
      syncLog.error = { message: err.message }
      await syncLog.save()
      throw err
    }
  }

  /**
   * Pushes price update to marketplace
   */
  async pushPrice(shop, { sku, price, externalListingId, variants }) {
    const service = SERVICE
    return this.withShopToken(shop, (token) => service.updatePrice(token, sku, price, 'USD', { shop, externalListingId, variants }))
  }

  /**
   * Looks up categories via marketplace taxonomy / recommendation API
   */
  async getCategories(shop, query = 'General', opts = {}) {
    const service = SERVICE
    if (typeof service.getCategories !== 'function') return []
    return this.withShopToken(shop, (token) => service.getCategories(token, query, { shop, ...opts }))
  }

  /** What each marketplace's listing API supports, so the List dialog can show the right fields. */
  listingCapabilities() {
    const service = SERVICE
    return service?.listingCapabilities || { canList: false, editAfterListing: [] }
  }

  /**
   * Pause, publish, end, relist or delete a listing using that shop's API.
   * Returns the fields to save on the listing document.
   */
  async applyListingAction(shop, listing, action, options = {}) {
    const allowed = (profiles.PROFILES[shop.marketplace]?.listingActions || []).some((item) => {
      if (item.id !== action) return false
      if (listing.marketplaceStatus && Array.isArray(item.raw)) return item.raw.includes(listing.marketplaceStatus)
      return item.statuses.includes(listing.status)
    })
    if (!allowed) throw new Error(`This ${CAPS.listingNoun || 'shop'} listing cannot ${action} in its current state.`)
    const service = SERVICE
    if (typeof service.applyListingAction !== 'function') throw new Error(`Listing actions are not available for ${shop.name}.`)
    return this.withShopToken(shop, (token) => service.applyListingAction(token, action, listing, { ...options, shop }))
  }

  /**
   * Removes the shop listing when the catalog product is deleted.
   * On TikTok, delete sets status DELETED.
   * On eBay, delete ends the listing via EndFixedPriceItem so it is no longer on sale.
   */
  async removeFromShop(shop, listing) {
    if (!shop || !listing?.externalListingId) return
    if (listing.marketplaceStatus === 'DELETED' || listing.status === 'ended') return
    const service = SERVICE
    if (typeof service.applyListingAction !== 'function') return
    await this.withShopToken(shop, (token) => service.applyListingAction(token, 'delete', listing, { shop })).catch((err) => {
      console.warn(`Failed to remove listing ${listing.externalListingId} from ${shop.name}:`, err.message)
    })
  }

  /** Keeps a removed shop product from being imported again. */
  async forgetListing(listing, extras = []) {
    const shopId = listing?.shopId
    if (!shopId) return
    const id = listing?.externalListingId
    const aliasList = id ? [id, `item-${id}`, `EBAY-${id}`] : []
    for (const keyToken of ignoreTokens(id, aliasList, extras)) {
      await IgnoredListing.updateOne(
        { shopId, productKey: keyToken },
        { $setOnInsert: { shopId, productKey: keyToken } },
        { upsert: true },
      )
    }
  }

  /** A new publish of the same SKU should sync again. */
  async rememberListing(shopId, tokens) {
    const keys = ignoreTokens(tokens)
    if (!shopId || !keys.length) return
    await IgnoredListing.deleteMany({ shopId, productKey: { $in: keys } })
  }

  async isForgotten(shopId, item, product) {
    const tokens = ignoreTokens(item?.externalListingId, item?.sku, item?.aliases, item?.matchSkus, product?.sku)
    if (!shopId || !tokens.length) return false
    const rows = await IgnoredListing.find({ shopId, productKey: { $in: tokens } }).select('_id').limit(1).lean()
    if (rows.length) return true
    const folded = new Set(tokens.map((token) => token.toLowerCase()))
    const stored = await IgnoredListing.find({ shopId }).select('productKey').lean()
    return stored.some((row) => folded.has(String(row.productKey || '').toLowerCase()))
  }

  /**
   * Looks up category attribute schema via eBay Taxonomy API
   */
  async getCategoryAttributes(shop, categoryId) {
    const service = SERVICE
    if (typeof service.getItemAspects !== 'function') return []
    return this.withShopToken(shop, (token) => service.getItemAspects(token, categoryId, { shop }))
  }

  /** Extra category requirements, such as TikTok certifications & size chart rules. */
  async getCategoryRules(shop, categoryId) {
    const service = SERVICE
    if (typeof service.getCategoryRules !== 'function') return []
    return this.withShopToken(shop, (token) => service.getCategoryRules(token, categoryId, { shop }))
  }

  /** Available brands for a shop/category (e.g., TikTok Shop brand picker). */
  async getBrands(shop, opts = {}) {
    const service = SERVICE
    if (typeof service.getBrands !== 'function') return []
    return this.withShopToken(shop, (token) => service.getBrands(token, { shop, ...opts }))
  }

  /** Saved size chart templates (e.g., TikTok Shop size charts). */
  async getSizeCharts(shop, opts = {}) {
    const service = SERVICE
    if (typeof service.getSizeCharts !== 'function') return []
    return this.withShopToken(shop, (token) => service.getSizeCharts(token, { shop, ...opts }))
  }

  /**
   * Processes refunds/returns across marketplaces
   */
  async processRefund(order, { reason, comment, amount }) {
    const shop = await Shop.findById(order.shopId)
    if (!shop || shop.status !== 'connected') {
      return { success: false, note: 'Shop not connected or credentials missing' }
    }
    const service = SERVICE
    if (typeof service.issueRefund !== 'function') {
      return { success: false, note: `${shop.marketplace} refunds are not available from this connector` }
    }
    return this.withShopToken(shop, (token) => service.issueRefund(token, order.externalOrderId, {
      reason,
      comment,
      amount,
      orderTotal: order.totals?.total,
      shop,
    }))
  }

  /**
   * Cancels unfulfilled order across marketplaces
   */
  async cancelOrder(order, { reason = 'OUT_OF_STOCK', comment = '' } = {}) {
    const shop = await Shop.findById(order.shopId)
    if (!shop || shop.status !== 'connected') {
      return { success: false, note: 'Shop not connected or credentials missing' }
    }
    const service = SERVICE
    if (typeof service.cancelOrder !== 'function') {
      return { success: false, note: `${shop.marketplace} order cancellation is not supported via API` }
    }
    return this.withShopToken(shop, (token) => service.cancelOrder(token, order.externalOrderId, { reason, comment, shop }))
  }

  /** Recent transactions and fees from the marketplace's finance API. */
  async getFinances(shop) {
    const service = SERVICE
    if (typeof service.getFinances !== 'function') return { transactions: [], total: 0 }
    return this.withShopToken(shop, (token) => service.getFinances(token, { shop }))
  }

  /** Listings as they are on the marketplace right now, in one shape for every shop. */
  async fetchShopListings(shop, token) {
    const service = SERVICE
    const hooks = HOOKS
    return hooks.fetchListings(this, shop, token, service)
  }

  /**
   * Pulls listings from the marketplace. The marketplace wins: title, description, price, stock
   * and images edited on eBay or TikTok overwrite the dashboard copy. Listings that are gone
   * from the marketplace are marked ended.
   */
  async syncListingsForShop(shop) {
    let fetched
    try {
      fetched = await this.withShopToken(shop, (token) => this.fetchShopListings(shop, token))
    } catch (err) {
      console.warn(`Listing sync failed for shop ${shop.name}:`, err.message)
      return { productsImported: 0, listingsLinked: 0, error: err.message }
    }

    let createdProducts = 0
    let updatedListings = 0
    const seenListingIds = []
    const failures = []
    for (const item of fetched.items) {
      if (!item.externalListingId) continue
      seenListingIds.push(item.externalListingId)
      try {
        const { created } = await this.saveSyncedListing(shop, item)
        if (created) createdProducts++
        updatedListings++
      } catch (err) {
        failures.push(`${item.externalListingId}: ${err.message}`)
      }
    }

    let ended = 0
    for (const id of fetched.seenIds || []) seenListingIds.push(id)
    // An empty answer for a shop that has live listings is treated as a failed read, not as
    // "everything ended"; ending listings needs a real, complete list.
    let complete = fetched.complete
    if (complete && !seenListingIds.length) {
      const live = await Listing.countDocuments({ shopId: shop._id, status: { $in: ['live', 'out_of_stock'] } })
      if (live > 0) {
        complete = false
        console.warn(`Listing sync for ${shop.name}: the marketplace returned no listings but ${live} are live here; not ending any.`)
      }
    }
    if (complete) {
      const seen = new Set()
      const seenProductKeys = new Set()
      for (const id of seenListingIds) {
        listingAliases(id).forEach((key) => seen.add(key))
        const pKey = productKey(id)
        if (pKey) seenProductKeys.add(pKey)
      }
      const cutoff = new Date(Date.now() - 10 * 60 * 1000)
      const candidates = await Listing.find({
        shopId: shop._id,
        status: { $in: SERVICE.endableStatuses || ['live', 'out_of_stock', 'pending', 'paused'] },
        externalListingId: { $exists: true, $nin: ['', null] },
        updatedAt: { $lt: cutoff },
      })
      for (const listing of candidates) {
        const ext = String(listing.externalListingId || '')
        const isMatched = ext.includes(':')
            ? seen.has(ext)
            : (listingAliases(ext).some((key) => seen.has(key)) || seenProductKeys.has(ext))
        if (isMatched) continue
        listing.status = 'ended'
        listing.syncError = `No longer returned by ${config[shop.marketplace]?.name || shop.marketplace}.`
        listing.lastSyncedAt = new Date()
        await listing.save()
        ended += 1
      }
    }
    if (failures.length) console.warn(`Listing sync for ${shop.name}: ${failures.length} item(s) failed. ${failures.slice(0, 3).join(' | ')}`)
    await Shop.updateOne({ _id: shop._id }, { lastSyncAt: new Date() })
    return { productsImported: createdProducts, listingsLinked: updatedListings, listingsEnded: ended, failed: failures.length }
  }

  /**
   * Applies a shop's stock change to the shared product stock. Only the change since this shop
   * was last read counts (a sale or an edit on that marketplace), so shops never overwrite each
   * other's numbers. The new shared stock is then pushed to the other shops.
   * `was` is the stock last seen on this listing (undefined if it was never read before).
   */
  async reconcileStock(product, listing, shop, was, now) {
    const before = Number(product.stock) || 0
    let stock = before
    let changed = false
    if (!Number.isFinite(was)) {
      const others = await Listing.countDocuments({ productId: product._id, marketplace: 'ebay', _id: { $ne: listing._id } })
      if (!others) {
        // Its only listing, so the marketplace number is the truth.
        stock = now
        changed = stock !== before
      } else if (now !== stock) {
        // First read of another listing of this product on this shop: it adopts the product stock.
        await this.propagateStock(product, { onlyListingId: listing._id })
        return
      }
    } else if (now !== was) {
      stock = Math.max(0, stock + (now - was))
      changed = true
    }
    if (!changed) return
    product.stock = stock
    await Product.updateOne({ _id: product._id }, { $set: { stock } })
    await InventoryLog.create({
      productId: product._id,
      shopId: shop._id,
      stockBefore: before,
      stockAfter: stock,
      change: stock - before,
      reason: 'sync',
    }).catch(() => {})
  }

  /** One listing's revise call for a dashboard edit; null when the shop can't revise listings. */
  async reviseOne(shop, listing, product, changes) {
    const service = SERVICE
    if (typeof service.reviseListing !== 'function') return null
    const payload = {
      ...changes,
      ...(changes.variants ? { variants: changes.variants } : product.variants?.length ? { variants: product.variants } : {}),
      ...(changes.images ? { images: this.publicImageUrls(changes.images) } : {}),
    }
    return this.withShopToken(shop, (token) => service.reviseListing(token, listing.externalListingId, payload, { shop, listing, product }))
  }

  /** Relists one ended listing on restock; null when the shop can't relist. */
  async relistOne(shop, listing, changes) {
    const service = SERVICE
    if (typeof service.relistListing !== 'function') return null
    return this.withShopToken(shop, (token) => service.relistListing(token, listing.externalListingId, {
      quantity: changes.quantity,
      ...(changes.price != null ? { price: changes.price } : {}),
      ...(changes.title ? { title: changes.title } : {}),
      ...(changes.description ? { description: changes.description } : {}),
    }))
  }

  /** One listing's stock push (the shared product stock). */
  async pushStockOne(shop, listing, product, quantity) {
    return this.pushStock(shop, {
      sku: product.sku,
      quantity,
      externalListingId: listing.externalListingId,
      productId: product._id,
      variants: product.variants,
      syncAllVariants: Boolean(product.variants?.length),
    })
  }

  /**
   * Pushes the product stock to ebay's own listings of it (each shop has its own products, so
   * nothing goes to another shop). A listing's stored stock is set before the push (and put back
   * if it fails) so the next sync reads no change and does not count the push as a sale.
   */
  async propagateStock(product, { onlyListingId = null } = {}) {
    const quantity = Math.max(0, Math.floor(Number(product.stock) || 0))
    const filter = { productId: product._id, marketplace: 'ebay', status: { $in: ['live', 'out_of_stock'] } }
    if (onlyListingId) filter._id = onlyListingId
    const listings = await Listing.find(filter)
    const results = []
    for (const listing of listings) {
      if (listing.stock === quantity) continue
      const shop = await Shop.findById(listing.shopId)
      if (!shop || shop.status !== 'connected') continue
      const before = { stock: listing.stock, status: listing.status }
      listing.stock = quantity
      listing.status = quantity > 0 ? 'live' : 'out_of_stock'
      await listing.save()
      try {
        const res = await this.pushStockOne(shop, listing, product, quantity)
        if (res?.status === 'ended' || res?.ended) {
          listing.status = 'ended'
          listing.marketplaceStatus = res.marketplaceStatus || 'Ended'
        }
        listing.syncError = null
        listing.lastSyncedAt = new Date()
        await listing.save()
        results.push({ shopName: shop.name, ok: true })
      } catch (err) {
        Object.assign(listing, before, { syncError: `Stock update failed: ${err.message}` })
        await listing.save()
        console.warn(`[stock] ${shop.name}: could not set ${product.sku} to ${quantity}: ${err.message}`)
        results.push({ shopName: shop.name, ok: false, error: err.message })
      }
    }
    return results
  }

  /** Pushes dashboard edits (title, description, images, price, stock) to ebay's live listings of this product. */
  async pushProductChanges(product, changes) {
    const results = []
    const listings = await Listing.find({ productId: product._id, marketplace: 'ebay', status: { $in: ['live', 'out_of_stock', 'pending', 'paused'] } })
    for (const listing of listings) {
      const shop = await Shop.findById(listing.shopId)
      if (!shop || shop.status !== 'connected') continue
      try {
        const res = await this.reviseOne(shop, listing, product, changes)
        if (res === null) continue // the listing API can't revise listings
        listing.syncError = null
        if (changes.price != null && !res?.skipped?.includes('price')) listing.price = changes.price
        if (changes.quantity != null) listing.stock = Math.max(0, Math.floor(Number(changes.quantity)))
        if (res?.status === 'ended' || res?.ended) {
          listing.status = 'ended'
          listing.marketplaceStatus = res.marketplaceStatus || 'Ended'
        } else if (changes.quantity != null && ['live', 'out_of_stock'].includes(listing.status)) {
          listing.status = Number(changes.quantity) > 0 ? 'live' : 'out_of_stock'
        }
        results.push({ shopName: shop.name, ok: true, ...(res?.skipped?.length ? { skipped: res.skipped } : {}) })
      } catch (err) {
        listing.syncError = err.message
        results.push({ shopName: shop.name, ok: false, error: err.message })
      }
      if (changes.quantity != null || !listing.lastSyncedAt) listing.lastSyncedAt = new Date()
      await listing.save()
    }
    // An ended listing is off sale; revising stock cannot bring it back, a restock relists it.
    if (Number(changes.quantity) > 0) {
      const ended = await Listing.find({ productId: product._id, marketplace: 'ebay', status: 'ended' })
      for (const listing of ended) {
        const shop = await Shop.findById(listing.shopId)
        if (!shop || shop.status !== 'connected') continue
        try {
          const result = await this.relistOne(shop, listing, changes)
          if (result === null) continue
          listing.status = result.status || 'live'
          if (result.externalListingId) listing.externalListingId = result.externalListingId
          listing.listingUrl = listingUrl('ebay', listing.externalListingId, '')
          listing.marketplaceStatus = 'Active'
          listing.stock = Math.max(0, Math.floor(Number(changes.quantity)))
          listing.syncError = null
          if (changes.price != null) listing.price = changes.price
          results.push({ shopName: shop.name, ok: true, relisted: true })
        } catch (err) {
          listing.syncError = err.message
          results.push({ shopName: shop.name, ok: false, error: err.message })
        }
        listing.lastSyncedAt = new Date()
        await listing.save()
      }
    }
    return results
  }

  /** Saves one marketplace listing, creating or updating its product. */
  async saveSyncedListing(shop, item) {
    const ids = [...new Set([...(item.aliases || []), ...listingAliases(item.externalListingId)])]
    let listing = null
    let consolidated = false
    listing = await Listing.findOne({
        shopId: shop._id,
        externalListingId: { $in: ids },
      })
    let product = listing ? await Product.findById(listing.productId) : null
    if (!product && item.matchSkus?.length) {
      product = await Product.findOne({ marketplace: 'ebay', $or: [{ sku: { $in: item.matchSkus } }, { 'variants.sku': { $in: item.matchSkus } }] })
    }
    if (await this.isForgotten(shop._id, item, product)) {
      if (product?.source === 'marketplace_sync') {
        const others = await Listing.countDocuments({ productId: product._id, ...(listing ? { _id: { $ne: listing._id } } : {}) })
        if (!others) {
          await Listing.deleteMany({ productId: product._id, shopId: shop._id })
          await Product.deleteOne({ _id: product._id })
        }
      }
      return { created: false, skipped: true }
    }
    // A rejected, draft, or deleted TikTok product is not a new catalog row. Search still returns it.
    if (!listing && ['DELETED', 'FAILED', 'DRAFT'].includes(item.marketplaceStatus)) {
      return { created: false, skipped: true }
    }
    if (listing?.marketplaceStatus === 'DELETED' && !['ACTIVATE', 'SELLER_DEACTIVATED'].includes(item.marketplaceStatus)) {
      return { created: false, skipped: true }
    }

    const fromMarketplace = {
      title: item.title,
      subtitle: item.subtitle,
      description: item.description,
      basePrice: item.price > 0 ? item.price : undefined,
      listPrice: item.listPrice > 0 ? item.listPrice : undefined,
      stock: Number.isFinite(item.stock) ? item.stock : undefined,
      images: item.images?.length ? item.images : undefined,
      category: item.category,
      brand: item.brand,
      brandId: item.brandId,
      mpn: item.mpn,
      conditionDescription: item.conditionDescription,
      dispatchTimeMax: item.dispatchTimeMax,
    }
    const created = !product
    if (created) {
      product = await Product.create({
        marketplace: 'ebay',
        sku: item.sku,
        ...Object.fromEntries(Object.entries(fromMarketplace).filter(([, value]) => value !== undefined && value !== '')),
        title: item.title || `Item ${item.externalListingId}`,
        weight: item.weight || 1,
        dimensions: item.dimensions || undefined,
        ...(item.identifierCode?.code ? { identifierCode: item.identifierCode } : {}),
        ...(item.bestOffer?.enabled ? { bestOffer: item.bestOffer } : {}),
        ...(item.shipping?.paidBy ? { ebayShipping: item.shipping } : {}),
        ...(item.sizeChart && (item.sizeChart.templateId || item.sizeChart.image) ? { sizeChart: item.sizeChart } : {}),
        attributes: item.attributes || undefined,
        ...(Array.isArray(item.variants) ? { variants: item.variants } : {}),
        status: item.listingStatus === 'live' ? 'active' : 'draft',
        source: 'marketplace_sync',
      })
    } else {
      for (const [field, value] of Object.entries(fromMarketplace)) {
        // Stock is not copied: a shop's stock only moves the shared stock by what changed on it
        // (see the stock block below), so shops do not overwrite each other.
        if (field === 'stock') continue
        if (value !== undefined && value !== '') product[field] = value
      }
      if (item.identifierCode?.code) product.identifierCode = item.identifierCode
      if (item.bestOffer?.enabled) product.bestOffer = item.bestOffer
      // Who pays shipping, as eBay has it now (the edit form starts from it).
      if (item.shipping?.paidBy) product.ebayShipping = item.shipping
      if (item.sizeChart && (item.sizeChart.templateId || item.sizeChart.image)) product.sizeChart = item.sizeChart
      if (Array.isArray(item.variants) && (item.variants.length > 0 || ((product.variants?.length)))) {
        product.variants = item.variants
      }
      if (item.weight != null && (product.weight == null || product.weight === 1)) product.weight = item.weight
      if (item.listingStatus === 'live' && product.status === 'draft') product.status = 'active'
      // A made-up SKU (draft or random ID) becomes the real one, if no other product uses it.
      if (isMachineSku(product.sku) && item.sku && !isMachineSku(item.sku) && item.sku !== product.sku
        && !(await Product.exists({ marketplace: 'ebay', sku: item.sku, _id: { $ne: product._id } }))) {
        product.sku = item.sku
      }
      await product.save()
    }

    if (!listing) listing = await Listing.findOne({ productId: product._id, shopId: shop._id })
    if (!listing && ['DELETED', 'FAILED', 'DRAFT'].includes(item.marketplaceStatus)) {
      if (created) await Product.deleteOne({ _id: product._id })
      return { created: false, skipped: true }
    }
    if (await this.isForgotten(shop._id, item, product)) {
      if (created) await Product.deleteOne({ _id: product._id })
      return { created: false, skipped: true }
    }
    if (!listing) listing = new Listing({ productId: product._id, shopId: shop._id })
    const wasStatus = listing.status
    const wasRaw = listing.marketplaceStatus
    const wasStock = listing.stock
    Object.assign(listing, {
      marketplace: shop.marketplace,
      externalListingId: item.externalListingId,
      price: Number.isFinite(item.price) ? item.price : listing.price,
      stock: Number.isFinite(item.stock) ? item.stock : listing.stock,
      status: item.listingStatus === 'live' && item.stock === 0 ? 'out_of_stock' : item.listingStatus,
      marketplaceStatus: item.marketplaceStatus || undefined,
      listingUrl: item.listingUrl || undefined,
      syncError: item.listingError || null,
      lastSyncedAt: new Date(),
      ...(item.detailed ? { detailSyncedAt: new Date() } : {}),
    })
    await listing.save()
    const upgradedFromSingle = false
    const prevStock = (consolidated || upgradedFromSingle) ? undefined : wasStock
    if (!created && Number.isFinite(item.stock)) await this.reconcileStock(product, listing, shop, prevStock, item.stock)
    const notify = require('../../../services/core/notify')
    await notify.listingStatusChanged(listing, shop, { wasStatus, wasRaw, imported: created }).catch(() => {})
    if (Number.isFinite(item.stock)) {
      await notify.stockChanged(product, shop, { was: wasStock, stock: item.stock }).catch(() => {})
    }
    return { created }
  }

  /**
   * Full synchronization for a single shop (orders, listings, and inbox where supported)
   */
  async syncAllForShop(shop) {
    const listingsResult = await this.syncListingsForShop(shop).catch((err) => ({ error: err.message }))
    const ordersResult = await this.syncOrdersForShop(shop).catch((err) => ({ error: err.message }))
    let inboxResult = null
    let newMessages = 0
    let updatedThreads = 0
    if (shop.apiAccess?.['messages']?.ok !== false) {
      inboxResult = await require('./services/inbox').syncAndReply(shop).catch((err) => ({ error: err.message }))
      newMessages = inboxResult?.newMessages || 0
      updatedThreads = inboxResult?.updatedThreads || 0
    }
    return {
      shopId: shop._id,
      shopName: shop.name,
      marketplace: shop.marketplace,
      orders: ordersResult,
      listings: listingsResult,
      ...(inboxResult ? { inbox: inboxResult, newMessages, updatedThreads } : {}),
    }
  }

  /** Imports conversations; `newInbound` lists buyer messages seen for the first time, `newNotices` new eBay notices. */
  async syncInboxForShop(shop) {
    const summary = { shopName: shop.name, marketplace: shop.marketplace, imported: 0, updatedThreads: 0, newInbound: [], newNotices: [] }
    const service = SERVICE
    if (typeof service.getInbox !== 'function') {
      return { ...summary, error: `${shop.name} inbox sync is not available.` }
    }
    let result
    try {
      result = await this.withShopToken(shop, (token) => service.getInbox(token, shop))
    } catch (err) {
      return { ...summary, error: this.messageAccessError(shop, err) }
    }
    const threads = Array.isArray(result) ? result : result.threads || []
    if (result.accountUsername && result.accountUsername !== shop.accountUsername) {
      await Shop.updateOne({ _id: shop._id }, { accountUsername: result.accountUsername })
      shop.accountUsername = result.accountUsername
    }

    let threadFetches = 0
    for (const thread of threads) {
      if (!thread.externalThreadId) continue
      const prev = await Conversation.findOne({ shopId: shop._id, externalThreadId: thread.externalThreadId })
        .select('lastMessageAt unreadCount lastMessagePreview listMarker').lean()
      const changed = threadChanged(prev, thread)
      const member = thread.replyable !== false
      // A thread synced before the marker existed is read once, to catch what eBay's list lagged on.
      const backfill = Boolean(prev) && !prev.listMarker && member

      let messagesToSave = thread.messages || []
      const wantsRead = (changed || backfill) && member && typeof service.getThreadMessages === 'function'
      // Past the per-sync cap the thread keeps its old marker, so the next sync reads it.
      const read = wantsRead && threadFetches < 10
      if (read) {
        threadFetches += 1
        const fullMessages = await this.withShopToken(shop, (token) =>
          service.getThreadMessages(token, shop, thread.externalThreadId, { conversationType: thread.conversationType || 'FROM_MEMBERS' }),
        ).catch(() => null)
        if (fullMessages?.length) messagesToSave = fullMessages
      }

      // eBay's list can lag its threads: show the newest of its line, the thread and what we stored.
      let latest = { at: thread.lastMessageAt || new Date(), preview: thread.lastMessagePreview || '' }
      if (member) {
        const stored = prev && !prev.listMarker
          ? await Message.findOne({ conversationId: prev._id }).sort({ sentAt: -1 }).select('sentAt text attachments').lean()
          : null
        latest = newest(
          latest,
          prev && { at: prev.lastMessageAt, preview: prev.lastMessagePreview },
          stored && { at: stored.sentAt, preview: messagePreview(stored) },
          ...messagesToSave.map((message) => ({ at: message.sentAt, preview: messagePreview(message) })),
        )
      }
      const moved = !prev || new Date(latest.at).getTime() !== new Date(prev.lastMessageAt || 0).getTime()
        || latest.preview !== (prev.lastMessagePreview || '')
      if (changed || moved) summary.updatedThreads += 1

      const convo = await Conversation.findOneAndUpdate(
        { shopId: shop._id, externalThreadId: thread.externalThreadId },
        {
          $set: {
            marketplace: shop.marketplace,
            status: thread.status || 'open',
            lastMessageAt: latest.at,
            lastMessagePreview: latest.preview,
            ...(thread.listMarker && (read || !wantsRead) ? { listMarker: String(thread.listMarker) } : {}),
            unreadCount: thread.unreadCount || 0,
            ...(thread.customerName ? { customerName: thread.customerName } : {}),
            ...(thread.replyable !== undefined ? { replyable: thread.replyable } : {}),
          },
        },
        { upsert: true, returnDocument: 'after' },
      )
      // Messages older than what this thread already showed are history found late, not news.
      const newSince = prev?.lastMessageAt ? new Date(prev.lastMessageAt).getTime() : -Infinity
      for (const message of messagesToSave) {
        if (!message.externalMessageId) continue
        const attachments = message.attachments || []
        const saved = await Message.updateOne(
          { shopId: shop._id, externalMessageId: message.externalMessageId },
          {
            $setOnInsert: {
              conversationId: convo._id,
              shopId: shop._id,
              direction: message.direction || 'inbound',
              senderType: message.senderType || 'customer',
              text: message.text || '',
              externalMessageId: message.externalMessageId,
              sentAt: message.sentAt || new Date(),
              deliveryStatus: 'delivered',
            },
            ...(attachments.length ? { $set: { attachments } } : {}),
          },
          { upsert: true },
        )
        if (saved.upsertedCount && message.direction === 'inbound'
          && new Date(message.sentAt || Date.now()).getTime() > newSince) {
          if (member) summary.newInbound.push({ conversationId: convo._id, messageId: saved.upsertedId })
        }
      }
      // eBay's own notices (account, orders, payments) are not buyers waiting for a reply. One is
      // new when its time moved on; only recent ones, so a first sync doesn't announce years of them.
      const noticeAt = new Date(thread.lastMessageAt || 0).getTime()
      if (!member && noticeAt > newSince && Date.now() - noticeAt < NOTICE_NEWS_MS) {
        summary.newNotices.push({ conversationId: convo._id, title: latest.preview || thread.customerName || 'eBay notice' })
      }
      summary.imported += 1
    }
    return summary
  }

  /** Recent messages of a conversation straight from the marketplace, oldest first. */
  async getThreadHistory(shop, convo, { markRead = false } = {}) {
    const service = SERVICE
    if (typeof service.getThreadMessages !== 'function') return []
    const conversationType = convo.replyable === false ? 'FROM_EBAY' : 'FROM_MEMBERS'
    return this.withShopToken(shop, (token) => service.getThreadMessages(token, shop, convo.externalThreadId, { conversationType, markRead }))
  }

  async markThreadRead(shop, convo) {
    const service = SERVICE
    if (typeof service.markConversationAsRead !== 'function' || !convo?.externalThreadId) return
    return this.withShopToken(shop, (token) => service.markConversationAsRead(token, shop, convo.externalThreadId))
  }

  /** Sends text to the buyer on the marketplace; returns `{ externalMessageId }`. */
  async sendReply(shop, convo, text) {
    const service = SERVICE
    if (typeof service.sendMessage !== 'function') {
      throw new Error(`Replying from the dashboard is not available for ${shop.name}.`)
    }
    if (convo.replyable === false) {
      throw new Error('This conversation is a marketplace notice and cannot be answered.')
    }
    try {
      return await this.withShopToken(shop, (token) => service.sendMessage(token, shop, convo.externalThreadId, text))
    } catch (err) {
      throw new Error(this.messageAccessError(shop, err))
    }
  }

}

module.exports = new Manager()
module.exports.shipToUpdate = shipToUpdate
