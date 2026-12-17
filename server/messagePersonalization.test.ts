import assert from 'node:assert/strict'
import test from 'node:test'
import { CampaignMessageRenderError, renderCampaignMessage } from './messagePersonalization.js'

test('chooses a spintax option and substitutes campaign variables', () => {
  const message = renderCampaignMessage(
    '{Hi|Hello|Hey}, {{name}} — see {{link}}',
    { name: 'Ari', link: 'https://example.test/offer' },
    () => 0.8,
  )

  assert.equal(message, 'Hey, Ari — see https://example.test/offer')
})

test('supports variables within spintax options', () => {
  const message = renderCampaignMessage(
    '{Hello {{name}}|Hi {{name}}}',
    { name: 'Ari', link: '' },
    () => 0.99,
  )

  assert.equal(message, 'Hi Ari')
})

test('rejects unknown variables and empty spintax options', () => {
  assert.throws(
    () => renderCampaignMessage('Hello {{username}}', { name: 'Ari', link: '' }),
    CampaignMessageRenderError,
  )
  assert.throws(
    () => renderCampaignMessage('{Hello||Hey}', { name: 'Ari', link: '' }),
    CampaignMessageRenderError,
  )
})

test('rejects a rendered message over Telegram’s character limit', () => {
  assert.throws(
    () => renderCampaignMessage('{{link}}', { name: 'Ari', link: 'x'.repeat(4097) }),
    /4096-character limit/,
  )
})
