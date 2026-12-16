export function parseCsv(text: string): string[][] {
  const input = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let afterQuote = false

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') {
        field += '"'
        index += 1
      } else if (character === '"') {
        quoted = false
        afterQuote = true
      } else {
        field += character
      }
      continue
    }

    if (afterQuote && character.trim() && character !== ',' && character !== '\r' && character !== '\n') {
      throw new Error('CSV contains unexpected text after a quoted field.')
    }
    if (character === '"') {
      if (field) throw new Error('CSV contains a quote inside an unquoted field.')
      quoted = true
    } else if (character === ',') {
      row.push(field)
      field = ''
      afterQuote = false
    } else if (character === '\r' || character === '\n') {
      row.push(field)
      if (row.some((cell) => cell.trim())) rows.push(row)
      row = []
      field = ''
      afterQuote = false
      if (character === '\r' && input[index + 1] === '\n') index += 1
    } else if (!afterQuote) {
      field += character
    }
  }

  if (quoted) throw new Error('CSV contains an unclosed quoted field.')
  if (field || row.length) {
    row.push(field)
    if (row.some((cell) => cell.trim())) rows.push(row)
  }
  return rows
}
