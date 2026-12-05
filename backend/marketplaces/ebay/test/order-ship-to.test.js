const test = require('node:test')
const assert = require('node:assert/strict')
const { freshRequire, stubModules } = require('../../../test/helpers/stub')

const order = {
  buyer: {
    username: 'jimf',
    buyerRegistrationAddress: { fullName: 'Jim Fields', contactAddress: { addressLine1: '902 N Madison St', city: 'Greencastle', stateOrProvince: 'IN', postalCode: '46135', countryCode: 'US' } },
  },
  fulfillmentStartInstructions: [{ shippingStep: { shipTo: {
    fullName: 'Jim Fields', primaryPhone: { phoneNumber: '7653765450' },
    contactAddress: { addressLine1: '3349 Hesler Rd', addressLine2: 'Unit 2', city: 'Rockville', stateOrProvince: 'IN', postalCode: '47872-8214', countryCode: 'US' },
  } } }],
}

test("an eBay order ships to eBay's ship-to, not the buyer's account address", () => {
  const { ebayRecipient } = freshRequire('marketplaces/ebay/hooks.js')
  const { address, buyer, fromShipTo } = ebayRecipient(order)
  assert.equal(fromShipTo, true)
  assert.deepEqual(address, { name: 'Jim Fields', street: '3349 Hesler Rd', street2: 'Unit 2', city: 'Rockville', state: 'IN', zip: '47872-8214', country: 'US' })
  assert.equal(buyer.phone, '7653765450')
})

test('no ship-to: the account address fills in', () => {
  const { ebayRecipient } = freshRequire('marketplaces/ebay/hooks.js')
  const { address, fromShipTo } = ebayRecipient({ buyer: order.buyer })
  assert.equal(fromShipTo, false)
  assert.equal(address.city, 'Greencastle')
})

test("a stored address that differs from eBay's ship-to is replaced; an incomplete one only fills gaps", () => {
  const restore = stubModules({ '/marketplace/connection': {} })
  try {
    const { shipToUpdate } = freshRequire('marketplaces/ebay/app/manager.js')
    const wrong = { street: '902 N Madison St', city: 'Greencastle', state: 'IN', zip: '46135', country: 'US' }
    const right = { name: 'Jim Fields', street: '3349 Hesler Rd', street2: '', city: 'Rockville', state: 'IN', zip: '47872-8214', country: 'US' }
    assert.deepEqual(shipToUpdate(wrong, right), right)
    assert.equal(shipToUpdate(right, right), null, 'the same address is left alone')
    assert.deepEqual(shipToUpdate({ street: 'A St', city: '' }, { city: 'Town' }), { street: 'A St', city: 'Town' })
  } finally { restore() }
})
