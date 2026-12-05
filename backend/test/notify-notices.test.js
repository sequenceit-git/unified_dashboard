const test = require('node:test')
const assert = require('node:assert/strict')
const { stubModules, freshRequire } = require('./helpers/stub')

function load() {
  const saved = []
  class Notification {
    constructor(fields) { Object.assign(this, fields) }
    static findOne() { return Promise.resolve(null) }
    static updateMany() { return Promise.resolve({}) }
    async save() { saved.push({ ...this }) }
  }
  const restore = stubModules({ '/models/Notification': Notification, '/models/Product': {}, './events': { publish: async () => {} } })
  return { notify: freshRequire('services/core/notify.js'), saved, restore }
}

const shop = { _id: 's1', marketplace: 'ebay', name: 'eBay Store' }

test("an eBay notice is its own alert, with eBay's subject, linking to the notices", async () => {
  const { notify, saved, restore } = load()
  try {
    await notify.fromSync('inbox', shop, { newMessages: 0, newNotices: ['Your eBay account has been restricted'] })
    assert.equal(saved.length, 1)
    assert.equal(saved[0].type, 'marketplace_notice')
    assert.equal(saved[0].title, 'eBay: Your eBay account has been restricted')
    assert.equal(saved[0].href, '/ebay/messages?type=notices')
  } finally { restore() }
})

test('buyer messages and notices are told apart', async () => {
  const { notify, saved, restore } = load()
  try {
    await notify.fromSync('inbox', shop, { newMessages: 1, newNotices: ['A', 'B'] })
    assert.deepEqual(saved.map((n) => n.type), ['new_message', 'marketplace_notice'])
    assert.equal(saved[1].title, '2 new eBay notices')
  } finally { restore() }
})
