export function distributeCampaignRecipients<T>(recipientIds: readonly T[], accountIds: readonly string[]) {
  if (!accountIds.length) throw new RangeError('At least one Telegram account is required.')
  return recipientIds.map((recipientId, index) => ({
    recipientId,
    accountId: accountIds[index % accountIds.length],
  }))
}
