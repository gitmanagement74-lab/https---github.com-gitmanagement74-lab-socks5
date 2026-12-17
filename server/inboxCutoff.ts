export function isMessageAtOrAfterInboxStart(sentAt: string, inboxStartedAt: string) {
  const messageTime = Date.parse(sentAt)
  const inboxStartTime = Date.parse(inboxStartedAt)
  return Number.isFinite(messageTime) && Number.isFinite(inboxStartTime) && messageTime >= inboxStartTime
}
