const test = require('node:test')
const assert = require('node:assert/strict')
const { stubModules, freshRequire } = require('../../../../test/helpers/stub')

const chain = (v) => { const p = Promise.resolve(v); for (const m of ['select', 'sort', 'limit', 'lean']) p[m] = () => p; return p }

function load(products, updates = []) {
  const restore = stubModules({
    '/models/Product': { find: () => chain(products) },
    '/models/Order': {
      findOne: () => Promise.resolve({ _id: 'o1', status: 'paid', shipping: {} }),
      findOneAndUpdate: async (q, update) => { updates.push(update); return { _id: 'o1', shopId: 's1', marketplace: 'ebay', ...update } },
    },
    '/models/Shop': {},
    '../manager': {},
    '/services/core/syncQueue': { enqueue: async () => ({}) },
    '/services/core/cache': { invalidate: async () => {} },
    '/services/core/events': { publish: async () => {} },
  })
  return { orders: freshRequire('marketplaces/ebay/app/services/orders.js'), restore }
}

test("order items carry their variant's photo, else the product's first", async () => {
  const { orders, restore } = load([{ _id: 'p1', images: ['main.jpg'], variants: [{ sku: 'S-RED', image: 'red.jpg' }, { sku: 'S-BLUE' }] }])
  try {
    const [row] = await orders.withItemImages([{ items: [
      { productId: 'p1', sku: 'S-RED', title: 'Red' },
      { productId: 'p1', sku: 'S-BLUE', title: 'Blue' },
      { productId: 'gone', sku: 'X', title: 'Unknown' },
    ] }])
    assert.deepEqual(row.items.map((item) => item.image), ['red.jpg', 'main.jpg', undefined])
  } finally { restore() }
})

test('an order can be marked shipped without tracking; the ship date is recorded', async () => {
  const updates = []
  const { orders, restore } = load([], updates)
  try {
    await orders.updateStatus({ params: { id: 'o1' }, body: { status: 'shipped' }, user: { role: 'admin' } })
    assert.equal(updates[0].status, 'shipped')
    assert.ok(updates[0]['shipping.shippedAt'] instanceof Date)
  } finally { restore() }
})
