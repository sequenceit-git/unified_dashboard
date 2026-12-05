/**
 * The inbox list's latest line. eBay's conversation list (`latestMessage`) can lag its threads:
 * a buyer's newer reply, or a message that is only photos, is missing there. So the list shows the
 * newest of what eBay's list says, the thread's messages and what is already stored.
 */

/** The links of a message's photos and files. */
function mediaUrls(message) {
  return (message?.messageMedia || []).map((media) => media?.mediaUrl).filter(Boolean).map(String)
}

/** A message's line in the inbox list: its text, else what it carries. */
function messagePreview(message) {
  const text = String(message?.text || '').trim()
  if (text) return text.slice(0, 100)
  const count = message?.attachments?.length || 0
  if (!count) return ''
  return count === 1 ? 'Photo' : `${count} photos`
}

/** The newest `{ at, preview }` of the candidates (falsy ones and bad dates skipped); a tie keeps the first. */
function newest(...candidates) {
  let best = null
  for (const candidate of candidates) {
    const time = candidate?.at ? new Date(candidate.at).getTime() : NaN
    if (Number.isNaN(time)) continue
    if (!best || time > best.time) best = { time, at: new Date(time), preview: candidate.preview || '' }
  }
  return best ? { at: best.at, preview: best.preview } : null
}

/**
 * Did eBay's list show something new for this thread since the last sync? Compares eBay's own
 * marker (its latest message id), never our corrected time, so a lagging list doesn't count as a
 * change on every sync. Rows stored before the marker existed fall back to time and unread count.
 */
function threadChanged(prev, thread) {
  if (!prev) return true
  if (Number(thread.unreadCount || 0) !== Number(prev.unreadCount || 0)) return true
  if (prev.listMarker) return String(thread.listMarker || '') !== prev.listMarker
  const next = thread.lastMessageAt ? new Date(thread.lastMessageAt).getTime() : 0
  const before = prev.lastMessageAt ? new Date(prev.lastMessageAt).getTime() : 0
  return next > before
}

module.exports = { mediaUrls, messagePreview, newest, threadChanged }
