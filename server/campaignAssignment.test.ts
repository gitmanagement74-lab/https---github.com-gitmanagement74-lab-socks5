import assert from 'node:assert/strict'
import test from 'node:test'
import { distributeCampaignRecipients } from './campaignAssignment.js'

test('distributes 1,000 recipients evenly across 200 accounts', () => {
  const recipientIds = Array.from({ length: 1000 }, (_, index) => `recipient-${index}`)
  const accountIds = Array.from({ length: 200 }, (_, index) => `account-${index}`)
  const assignments = distributeCampaignRecipients(recipientIds, accountIds)
  const counts = new Map(accountIds.map((accountId) => [accountId, 0]))

  for (const assignment of assignments) {
    counts.set(assignment.accountId, (counts.get(assignment.accountId) ?? 0) + 1)
  }

  assert.equal(assignments.length, 1000)
  assert.deepEqual([...counts.values()], Array(200).fill(5))
  assert.deepEqual(assignments.slice(0, 200).map((assignment) => assignment.accountId), accountIds)
})

test('rejects recipient assignment without a selected account', () => {
  assert.throws(() => distributeCampaignRecipients(['recipient-1'], []), /At least one Telegram account is required/)
})
