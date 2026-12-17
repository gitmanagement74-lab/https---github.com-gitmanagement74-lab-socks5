import assert from 'node:assert/strict'
import test from 'node:test'
import { isMessageAtOrAfterInboxStart } from './inboxCutoff.js'

test('includes messages at or after the account inbox start time', () => {
  const inboxStartedAt = '2026-12-18T10:00:00.000Z'

  assert.equal(isMessageAtOrAfterInboxStart('2026-12-18T10:00:00.000Z', inboxStartedAt), true)
  assert.equal(isMessageAtOrAfterInboxStart('2026-12-18T10:00:01.000Z', inboxStartedAt), true)
  assert.equal(isMessageAtOrAfterInboxStart('2026-12-18T09:59:59.999Z', inboxStartedAt), false)
})

test('excludes messages with invalid timestamps', () => {
  assert.equal(isMessageAtOrAfterInboxStart('not a timestamp', '2026-12-18T10:00:00.000Z'), false)
})
