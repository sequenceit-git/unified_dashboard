const test = require('node:test')
const assert = require('node:assert/strict')
const { freshRequire } = require('../../../test/helpers/stub')

// The shape of an eBay notice email: body, a button, the order block, then eBay's footer.
const html = `<html><head><style>p{}</style></head><body>
<div>&#847; &#847; &#847;</div>
<h1>Send a return shipping label, shop</h1><p>Hi Sam,</p>
<p>You accepted a return for this item. Send a label to the buyer by Nov 17.</p>
<a href="https://www.ebay.com/rt/ReturnDetails?returnId=1">&nbsp; See return details &nbsp;</a>
<p>If you have any questions or concerns, just get in touch . We’re here to help.</p>
<a href="https://www.ebay.com/help/home">get in touch</a>
<p>Item title</p><p>Order number:</p><p>09-15247-11323</p><p>Return ID:</p><p>5333822885</p>
<p>Email Reference ID: [#abc]</p><p>Please see our Payments Terms of Use .</p>
<a href="https://www.ebay.com/settings/emailPrefs">email preferences</a>
<p>eBay C&zwnj;ommerce I&zwnj;nc., 2&zwnj;065 Hamilton Ave.</p></body></html>`

test("a notice's text stops at eBay's footer and keeps label and value together", () => {
  const { noticeText } = freshRequire('marketplaces/ebay/noticeContent.js')
  const text = noticeText(html)
  assert.match(text, /^Send a return shipping label, shop/)
  assert.match(text, /Order number: 09-15247-11323/)
  assert.match(text, /Return ID: 5333822885/)
  assert.doesNotMatch(text, /Email Reference|Terms of Use|Hamilton|get in touch|͏/)
})

test("a notice's buttons: its own eBay actions, not footer or help links", () => {
  const { noticeActions } = freshRequire('marketplaces/ebay/noticeContent.js')
  assert.deepEqual(noticeActions(html), [{ label: 'See return details', url: 'https://www.ebay.com/rt/ReturnDetails?returnId=1' }])
  assert.deepEqual(noticeActions('<a href="https://evil.example.com/x">See details</a>'), [], 'only eBay links')
})

test('the order a notice names', () => {
  const { noticeOrderId } = freshRequire('marketplaces/ebay/noticeContent.js')
  assert.equal(noticeOrderId('Item\nOrder number: 09-15247-11323'), '09-15247-11323')
  assert.equal(noticeOrderId('Your statement is ready'), '')
})

test('inbox pill counts use the same filters as the list', async () => {
  const { conversationCounts } = freshRequire('marketplaces/ebay/app/services/inboxQuery.js')
  const asked = []
  const out = await conversationCounts(async (filter) => { asked.push(filter); return asked.length }, 'open')
  assert.deepEqual(out, { buyers: 1, unread: 2, all: 3, notices: 4 })
  assert.deepEqual(asked[3], { status: 'open', replyable: false })
})
