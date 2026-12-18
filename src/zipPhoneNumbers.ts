const MAX_ZIP_ENTRIES = 5000
const MAX_CENTRAL_DIRECTORY_SIZE = 5 * 1024 * 1024
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50
const CENTRAL_DIRECTORY_ENTRY_SIGNATURE = 0x02014b50

function phoneNumbersInPath(path: string) {
  const phoneNumbers = new Set<string>()
  const components = path.split(/[\\/]/)
  const accountFolder = components[0]
  if (accountFolder && /^[1-9]\d{6,14}$/.test(accountFolder)) {
    phoneNumbers.add(`+${accountFolder}`)
  }
  for (const component of components) {
    const name = component.replace(/\.[^.]+$/, '')
    const candidates = name.match(/(?:\+|00)[\d\s()._-]+/g) ?? []
    for (const candidate of candidates) {
      let digits = candidate.replace(/\D/g, '')
      if (candidate.trimStart().startsWith('00')) digits = digits.slice(2)
      if (/^[1-9]\d{6,14}$/.test(digits)) phoneNumbers.add(`+${digits}`)
    }
  }
  return phoneNumbers
}

export async function extractPhoneNumbersFromZip(file: Blob) {
  const tailOffset = Math.max(0, file.size - 22 - 0xffff)
  const tail = new DataView(await file.slice(tailOffset).arrayBuffer())
  let endOffset = -1

  for (let offset = tail.byteLength - 22; offset >= 0; offset -= 1) {
    if (tail.getUint32(offset, true) !== END_OF_CENTRAL_DIRECTORY_SIGNATURE) continue
    const commentLength = tail.getUint16(offset + 20, true)
    if (offset + 22 + commentLength === tail.byteLength) {
      endOffset = offset
      break
    }
  }
  if (endOffset < 0) throw new Error('The selected file is not a valid ZIP archive.')

  const diskNumber = tail.getUint16(endOffset + 4, true)
  const centralDirectoryDisk = tail.getUint16(endOffset + 6, true)
  const diskEntryCount = tail.getUint16(endOffset + 8, true)
  const entryCount = tail.getUint16(endOffset + 10, true)
  const centralDirectorySize = tail.getUint32(endOffset + 12, true)
  const centralDirectoryOffset = tail.getUint32(endOffset + 16, true)
  const endOfCentralDirectoryOffset = tailOffset + endOffset

  if (diskNumber !== 0 || centralDirectoryDisk !== 0 || diskEntryCount !== entryCount) {
    throw new Error('Multi-disk ZIP archives are not supported.')
  }
  if (entryCount === 0xffff || centralDirectorySize === 0xffffffff || centralDirectoryOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported. Recreate this as a standard ZIP archive.')
  }
  if (entryCount > MAX_ZIP_ENTRIES || centralDirectorySize > MAX_CENTRAL_DIRECTORY_SIZE) {
    throw new Error(`The ZIP archive exceeds the import limit of ${MAX_ZIP_ENTRIES} entries.`)
  }
  if (centralDirectoryOffset + centralDirectorySize > endOfCentralDirectoryOffset) {
    throw new Error('The ZIP archive has an invalid central directory.')
  }

  const directory = new DataView(
    await file.slice(centralDirectoryOffset, centralDirectoryOffset + centralDirectorySize).arrayBuffer(),
  )
  const decoder = new TextDecoder()
  const phoneNumbers = new Set<string>()
  let unmatchedEntries = 0
  let offset = 0

  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > directory.byteLength
      || directory.getUint32(offset, true) !== CENTRAL_DIRECTORY_ENTRY_SIGNATURE) {
      throw new Error('The ZIP archive has a malformed central directory.')
    }
    const nameLength = directory.getUint16(offset + 28, true)
    const extraLength = directory.getUint16(offset + 30, true)
    const commentLength = directory.getUint16(offset + 32, true)
    const recordEnd = offset + 46 + nameLength + extraLength + commentLength
    if (nameLength > 2048 || recordEnd > directory.byteLength) {
      throw new Error('The ZIP archive contains an invalid entry name.')
    }

    const nameBytes = new Uint8Array(directory.buffer, directory.byteOffset + offset + 46, nameLength)
    const entryName = decoder.decode(nameBytes)
    const entryNumbers = phoneNumbersInPath(entryName)
    if (!entryName.endsWith('/') && entryNumbers.size === 0) unmatchedEntries += 1
    for (const phoneNumber of entryNumbers) phoneNumbers.add(phoneNumber)
    offset = recordEnd
  }

  return { phoneNumbers: [...phoneNumbers], unmatchedEntries }
}
