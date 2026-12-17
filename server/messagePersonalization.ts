export class CampaignMessageRenderError extends Error {}

type MessageVariables = { name: string; link: string }

export function renderCampaignMessage(
  template: string,
  variables: MessageVariables,
  chooseVariant: () => number = Math.random,
) {
  const placeholders = [...template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)]
  const unsupported = placeholders.find(([, name]) => !['name', 'link'].includes(name.trim().toLowerCase()))
  if (unsupported) {
    throw new CampaignMessageRenderError(`Unsupported message variable {{${unsupported[1]}}}.`)
  }

  const variableNames: Array<keyof MessageVariables> = []
  const protectedTemplate = template.replace(/\{\{\s*(name|link)\s*\}\}/gi, (_match, name: string) => {
    const variableName = name.toLowerCase() === 'link' ? 'link' : 'name'
    const index = variableNames.push(variableName) - 1
    return `\uE000${index}\uE001`
  })

  const expanded = protectedTemplate.replace(/\{([^{}]+)\}/g, (group, content: string) => {
    const options = content.split('|')
    if (options.length < 2) return group
    if (options.some((option) => !option.trim())) {
      throw new CampaignMessageRenderError('Spintax groups cannot contain empty alternatives.')
    }
    const selectedIndex = Math.min(options.length - 1, Math.max(0, Math.floor(chooseVariant() * options.length)))
    return options[selectedIndex] ?? group
  })

  const rendered = expanded.replace(/\uE000(\d+)\uE001/g, (_token, index: string) => (
    variables[variableNames[Number(index)] ?? 'name']
  ))
  if (rendered.length > 4096) {
    throw new CampaignMessageRenderError('Expanded campaign message exceeds Telegram’s 4096-character limit; no message was sent.')
  }
  return rendered
}
