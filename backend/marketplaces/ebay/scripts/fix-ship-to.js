/**
 * Re-reads eBay's ship-to for stored eBay orders and fixes those saved with the buyer's account
 * address instead (new syncs already use the ship-to: hooks.js ebayRecipient). Prints counts only.
 *
 *   docker compose exec backend npm run ebay-fix-ship-to                       # dry run, last 120 days
 *   docker compose exec backend npm run ebay-fix-ship-to -- --days=365 --apply # backs up, then writes
 *
 * Backup: /app/backups/ebay-fix-ship-to-<time>/orders.json (still encrypted; copy it out with docker cp).
 */
const fs = require('fs')
const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '..', '..', '..', '..', '.env'), quiet: true })

const mongoose = require('mongoose')
const connectDB = require('../../../config/db')
const Order = require('../../../models/Order')
const Shop = require('../../../models/Shop')

async function main() {
  const apply = process.argv.includes('--apply')
  const days = Number((process.argv.find((arg) => arg.startsWith('--days=')) || '').split('=')[1]) || 120
  await connectDB(process.env.MONGODB_URL || process.env.MONGO_URI)
  const manager = require('../app/manager')
  const { shipToUpdate } = manager
  const service = require('../service')
  const { ebayRecipient } = require('../hooks')
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  const changes = []
  let checked = 0
  let unread = 0

  for (const shop of await Shop.find({ marketplace: 'ebay', status: 'connected' })) {
    const orders = await Order.find({ shopId: shop._id, placedAt: { $gte: since } }).select('externalOrderId shippingAddress')
    await manager.withShopToken(shop, async (token) => {
      for (const order of orders) {
        const raw = await service.getOrder(token, order.externalOrderId).catch(() => null)
        if (!raw?.orderId) { unread += 1; continue }
        checked += 1
        const { address, fromShipTo } = ebayRecipient(raw)
        if (!fromShipTo) continue
        const prev = order.shippingAddress?.toObject?.() || {}
        const next = shipToUpdate(prev, address)
        if (next) changes.push({ order, next })
      }
    })
    console.log(`${shop.name}: ${orders.length} order(s) since ${since.toISOString().slice(0, 10)}`)
  }

  console.log(`Checked ${checked} order(s) with eBay${unread ? `, ${unread} could not be read` : ''}; ${changes.length} ship-to address(es) to fix.`)
  if (!apply || !changes.length) {
    if (!apply && changes.length) console.log('Dry run: nothing written. Add --apply to fix them.')
    return
  }

  const dir = path.join(__dirname, '..', '..', '..', 'backups', `ebay-fix-ship-to-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  fs.mkdirSync(dir, { recursive: true })
  const { EJSON } = mongoose.mongo.BSON
  const rawRows = await mongoose.connection.db.collection('orders')
    .find({ _id: { $in: changes.map(({ order }) => order._id) } }, { projection: { externalOrderId: 1, shippingAddress: 1 } }).toArray()
  fs.writeFileSync(path.join(dir, 'orders.json'), rawRows.map((doc) => EJSON.stringify(doc, { relaxed: false })).join('\n'))
  console.log(`Backup written to ${dir}`)

  for (const { order, next } of changes) {
    order.shippingAddress = next
    await order.save()
  }
  console.log(`Fixed ${changes.length} order(s).`)
}

main()
  .then(() => mongoose.disconnect())
  .catch(async (err) => {
    console.error(err)
    await mongoose.disconnect().catch(() => {})
    process.exit(1)
  })
