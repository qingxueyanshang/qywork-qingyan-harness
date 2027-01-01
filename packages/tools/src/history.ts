import { CloudSkillPort } from './cloud-skills/port.ts'
import { replaySkillText } from './cloud-skills/source.ts'
import { makeHistoryTool } from './history/read.ts'

export const readHistoryTool = makeHistoryTool(async (ctx, texts) => {
  const cloud = ctx.port(CloudSkillPort)
  if (!cloud) return null
  for (const [i, text] of texts.entries()) {
    const next = await replaySkillText(cloud, text)
    if (typeof next === 'string') return next
    texts[i] = next
  }
  return null
})
