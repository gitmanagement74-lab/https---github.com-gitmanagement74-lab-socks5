import assert from 'node:assert/strict'
import test from 'node:test'
import { extractPhoneNumbersFromZip } from '../src/zipPhoneNumbers.ts'

function zipWithNames(names: string[]) {
  const entries = names.map((name) => {
    const nameBytes = Buffer.from(name)
    const entry = Buffer.alloc(46 + nameBytes.length)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(nameBytes.length, 28)
    nameBytes.copy(entry, 46)
    return entry
  })
  const directory = Buffer.concat(entries)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(names.length, 8)
  end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(0, 16)
  return new Blob([directory, end])
}

test('extracts unique international phone numbers from ZIP entry names only', async () => {
  const archive = zipWithNames([
    '+91_9876543210.session',
    'accounts/+442071838750.session',
    '+91_9876543210.session-journal',
    'README.txt',
  ])

  const result = await extractPhoneNumbersFromZip(archive)

  assert.deepEqual(result.phoneNumbers.sort(), ['+442071838750', '+919876543210'])
  assert.equal(result.unmatchedEntries, 1)
})

test('extracts numbers from numeric top-level account folders, not numeric filenames', async () => {
  const archive = zipWithNames([
    '919876543210/tdata/key_datas',
    '919876543210/2FA.txt',
    '441234567890/tdata/maps',
    'README/123456789012.txt',
  ])

  const result = await extractPhoneNumbersFromZip(archive)

  assert.deepEqual(result.phoneNumbers.sort(), ['+441234567890', '+919876543210'])
  assert.equal(result.unmatchedEntries, 1)
})

test('rejects invalid ZIP data', async () => {
  await assert.rejects(
    extractPhoneNumbersFromZip(new Blob(['not a zip'])),
    /not a valid ZIP archive/,
  )
})
