/**
 * An eBay notice (a FROM_EBAY message: a full HTML email) as something to read and act on:
 * the email's text without eBay's footer, its action buttons (See return details, See statement,
 * Change your password…) and the order it is about, when it names one.
 */
const { htmlToText } = require('./format')

// Where eBay's footer starts: everything from here on is preferences, legal text and addresses.
const FOOTER = /^(email reference id|update your email preferences|please see our payments terms|you are receiving this email|learn about account protection|ebay (commerce )?inc\.,? (sent this|\d)|copyright |please don't reply to this message|please don’t reply to this message|ebay document id|visit our privacy notice|your opinions? matters?\. rate this email)/i
// Lines every notice carries that say nothing about this notice.
const FILLER = /^(if you have any questions or concerns, just get in touch|thanks for (your patience and for )?being (a )?part of the ebay community|get in touch\.?$|we're here to help|we’re here to help)/i
// Footer and help links, never the notice's own action.
const NOT_ACTIONS = /\/help\/home|terms|emailprefs|unsubscribe|protecting-account|privacy|user-agreement|useragreement|\/help\/contact|communication|marketing\.ebay|change-preferences|ocsnext\.ebay|ebayisapi\.dll|money-back-guarantee/i

const decode = (value) => String(value || '')
  .replace(/&zwnj;|&#8204;|&#847;|[\u034f\u200b-\u200d\u2060\ufeff\u00ad]/gi, '')
  .replace(/&nbsp;| /gi, ' ')
  .replace(/&copy;/gi, '©')
  .replace(/&rsquo;|&#8217;/gi, '’')
  .replace(/&amp;/gi, '&')

/** The email's text: up to eBay's footer, without the filler lines. */
function noticeText(html) {
  const lines = decode(htmlToText(html)).split('\n').map((line) => line.trim())
  const out = []
  for (const line of lines) {
    if (FOOTER.test(line)) break
    if (!line || FILLER.test(line)) {
      if (out.length && out[out.length - 1] !== '') out.push('')
      continue
    }
    // "Order number:" and its value come on two lines; keep them together.
    if (out.length && /:$/.test(out[out.length - 1]) && out[out.length - 1].length < 40) out[out.length - 1] += ` ${line}`
    else out.push(line)
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

/** The notice's own buttons: eBay links with a label, without footer and help links. */
function noticeActions(html) {
  const actions = []
  for (const match of String(html || '').matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = decode(match[1]).trim()
    const label = decode(match[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    if (!label || label.length > 60 || !/^https:\/\/([\w-]+\.)*ebay\.com\//i.test(url) || NOT_ACTIONS.test(url)) continue
    if (/^(get in touch|contact us|learn more|here|help & contact|email preferences|communication preferences)$/i.test(label)) continue
    if (actions.some((action) => action.label.toLowerCase() === label.toLowerCase())) continue
    actions.push({ label, url })
    if (actions.length === 4) break
  }
  return actions
}

/** The eBay order number a notice names ("Order number: 09-15247-11323"), or ''. */
function noticeOrderId(text) {
  return (String(text || '').match(/order (?:number|id|#)\s*:?\s*(\d{2}-\d{5}-\d{5})/i) || [])[1] || ''
}

module.exports = { noticeText, noticeActions, noticeOrderId }
