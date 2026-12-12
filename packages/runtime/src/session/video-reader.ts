/** 会话与画布共用的客户端视频读取。适配器只传递本次请求已绑定的视频路径。 */
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import type { ProviderProfile } from '@qywork/ai'
import { type OfficePort, officeRunDir, readNativeVideo } from '@qywork/tools'
import { collectSecrets, type QyConfig } from '../config.ts'

export function videoReaderFor(
  office: OfficePort | null | undefined,
  workspaceRoot: string | undefined,
  config: QyConfig,
  signal: AbortSignal,
): Pick<ProviderProfile, 'videoReader'> {
  if (!office?.videoDecoder || !office.enabled() || !workspaceRoot) return {}
  return {
    async videoReader(path, call, requestSignal) {
      if (!office.enabled()) return '视频解码已关闭。'
      const active = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal
      active.throwIfAborted()
      const scope = {
        workspaceRoot,
        conversationId: 'media-frames',
        runId: randomUUID(),
        readOnlyRoots: [path],
        denyNetwork: true,
        signal: active,
        secrets: collectSecrets(config),
      }
      try {
        return await readNativeVideo(scope, office, path, call)
      } finally {
        await rm(officeRunDir(workspaceRoot, scope.conversationId, scope.runId), {
          recursive: true,
          force: true,
        }).catch(() => {})
      }
    },
  }
}
