const test = require('node:test')
const assert = require('node:assert/strict')
const { freshRequire } = require('../../../test/helpers/stub')

/** eBay's Trading endpoint stand-in: refuses any call naming one of `refused`. */
function fakeEbay(refused) {
  const calls = []
  const original = global.fetch
  global.fetch = async (url, init) => {
    const events = [...String(init.body).matchAll(/<EventType>(.*?)<\/EventType>/g)].map((m) => m[1])
    calls.push(events)
    const bad = events.find((event) => refused.includes(event))
    const body = bad
      ? `<SetNotificationPreferencesResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>Bad event</ShortMessage><LongMessage>Invalid event type ${bad}.</LongMessage><SeverityCode>Error</SeverityCode></Errors></SetNotificationPreferencesResponse>`
      : '<SetNotificationPreferencesResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack></SetNotificationPreferencesResponse>'
    return { status: 200, text: async () => body }
  }
  return { calls, restore: () => { global.fetch = original } }
}

test('one event eBay refuses no longer drops the others: the rest are kept, the refused one is named', async () => {
  const { calls, restore } = fakeEbay(['ReturnEscalated'])
  try {
    const trading = freshRequire('marketplaces/ebay/trading.js')
    const events = ['FixedPriceTransaction', 'MyMessagesM2MMessage', 'MyMessageseBayMessage', 'ReturnEscalated', 'BuyerCancelRequested']
    const out = await trading.setNotificationPreferences('tok', { url: 'https://x/api/ebay/notifications', events })
    assert.deepEqual(out.enabled, ['FixedPriceTransaction', 'MyMessagesM2MMessage', 'MyMessageseBayMessage', 'BuyerCancelRequested'])
    assert.equal(out.rejected.length, 1)
    assert.equal(out.rejected[0].event, 'ReturnEscalated')
    assert.match(out.rejected[0].error, /Invalid event type/)
    assert.equal(calls.length, 1 + 1 + 3 + 1, 'all, the core set, each other event alone, then everything taken')
    assert.deepEqual(calls.at(-1), out.enabled)
  } finally { restore() }
})

test('every event accepted: one call', async () => {
  const { calls, restore } = fakeEbay([])
  try {
    const trading = freshRequire('marketplaces/ebay/trading.js')
    const out = await trading.setNotificationPreferences('tok', { url: 'https://x', events: ['ItemSold', 'MyMessageseBayMessage'] })
    assert.deepEqual(out, { enabled: ['ItemSold', 'MyMessageseBayMessage'], rejected: [] })
    assert.equal(calls.length, 1)
  } finally { restore() }
})
