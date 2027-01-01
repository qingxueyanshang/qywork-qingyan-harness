import { createResource, createSignal, For, Show } from 'solid-js'
import { nativeProject } from '../../lib/devices/native.ts'
import { loaded, suspendUntil } from '../../lib/resource.ts'
import { sessionSignal } from '../../lib/session.ts'
import { targetFeatures } from '../../lib/store/devices.ts'
import {
  askInChat,
  deleteMcp,
  extensionsRevision,
  importMcp,
  loadMcp,
  pickFiles,
  type Scope,
  workspace,
} from '../../lib/store/index.ts'
import { IconTrash } from '../Icons.tsx'
import { LoadState } from './LoadState.tsx'
import { EmptyBox, EntryCard, Section } from './Page.tsx'
import { ScopeTabs } from './Scope.tsx'
import { newMcpPrompt } from './ScopePrompts.ts'

/**
 * MCP。
 *
 * 标签页选择层级，列表随之过滤。若不按层过滤，「项目」标签页中会列出全局配置的 server，而该标签页
 * 显示的路径指向另一个文件。
 *
 * 失败与成功一并列出，每个已配置的 server 只渲染一张卡片，将对应的状态或失败原因合并显示在卡片内。
 * 另一种情况更难发现：握手成功但没有任何工具。只提供 prompts 的 server 能够连接，`tools/list`
 * 返回空列表且不报告任何错误，界面上只表现为已配置而没有任何效果，因此 `unsupported` 也必须显示。
 *
 * 无法归属到具体已配置服务的失败记录在两层都显示：它没有可归属的层级，只显示在另一个标签页中等于未报告。
 *
 * 本页不编辑单条配置，支持删除当前层已配置的条目。server 的配置格式按 transport 分为两种（stdio 需要
 * command/args/env/cwd，http 需要 url 和 headers），还需要了解对应包的命令行写法，
 * 用户无法在界面上判断这些字段应填写的内容。
 * 因此「新增」把当前标签页的作用域一并交给模型（`askInChat`），由专用工具写入对应层的 `mcp.json`；
 * 「导入」合并一份现有配置。
 */

function DeleteButton(props: { name: string; disabled: boolean; onDelete: () => void }) {
  return (
    <button
      class="icon-btn"
      type="button"
      aria-label={`删除 MCP 服务 ${props.name}`}
      data-tip="删除"
      disabled={props.disabled}
      onClick={() => props.onDelete()}
    >
      <IconTrash size={13} />
    </button>
  )
}

export default function McpSettings() {
  const [data, { refetch }] = createResource(() => [workspace()?.id, extensionsRevision()], loadMcp)
  suspendUntil(() => !data.loading)
  const [scope, setScope] = sessionSignal<Scope>('qywork.settings.mcp.scope', 'project')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  /**
   * 从本机的现有配置文件合并。通常是从其他 MCP 客户端完整复制的配置。
   *
   * 只取选中的第一个文件：合并两份配置需要先解决它们之间的同名冲突，不在本功能范围内。
   */
  const browse = async () => {
    if (!nativeProject()) return
    setBusy(true)
    setError(null)
    try {
      const picked = (await pickFiles())[0]
      // 取消不是错误。
      if (!picked) return
      const result = await importMcp(scope(), picked)
      if (!result.activation.connected)
        setError(
          `配置已保存，连接失败：${result.activation.failures.map((f) => f.reason).join('；')}`,
        )
      await refetch()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (name: string, targetScope: Scope) => {
    setBusy(true)
    setError(null)
    try {
      await deleteMcp(name, targetScope)
      await refetch()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const servers = () => (loaded(data)?.servers ?? []).filter((s) => s.scope === scope())

  /** 已连接服务的附加失败记录（如工具重名跳过），显示在对应的已连接卡片内。 */
  const failuresOf = (name: string) =>
    (loaded(data)?.failures ?? []).filter((f) => f.server === name)

  /**
   * 本层已配置但未连接的 server，每项合并其连接失败原因并只渲染一张卡片。
   * 项目层待确认的服务尚未启动，不关联同名失败记录。
   */
  const unconnected = () => {
    const d = loaded(data)
    if (!d) return []
    return d.configured
      .filter(
        (c) =>
          c.scope === scope() && !d.servers.some((s) => s.name === c.name && s.scope === c.scope),
      )
      .map((c) => ({
        ...c,
        reasons: c.pendingCommand
          ? []
          : d.failures.filter((f) => f.server === c.name).map((f) => f.reason),
      }))
  }

  /**
   * 无法归属到任何已配置服务的失败记录，在两层都显示。
   * 与顶层 `data.error` 相同的配置文件报错不再重复渲染。
   */
  const orphanFailures = () => {
    const d = loaded(data)
    if (!d) return []
    return d.failures.filter((f) => {
      if (d.error !== null && f.server === d.configPath && f.reason === d.error) return false
      const owned =
        d.configured.some((c) => c.name === f.server && !c.pendingCommand) ||
        d.servers.some((s) => s.name === f.server)
      return !owned
    })
  }

  const hasUnconnected = () => unconnected().length > 0 || orphanFailures().length > 0
  const isEmpty = () => servers().length === 0 && !hasUnconnected()

  return (
    <Show
      when={loaded(data)}
      fallback={<LoadState error={data.error} onRetry={() => void refetch()} />}
    >
      {(d) => (
        <>
          <ScopeTabs
            value={scope()}
            onChange={(s) => {
              setScope(s)
              setError(null)
            }}
            dirs={d().files.map((f) => ({ scope: f.scope, dir: f.path }))}
            actions={
              <>
                {/* 导入仅在桌面外壳中提供：网页中没有系统文件选择器，
                    保留点击后无响应的按钮违背 B5。 */}
                <Show when={nativeProject()}>
                  <button
                    class="btn-ghost sm"
                    type="button"
                    disabled={busy()}
                    onClick={() => void browse()}
                  >
                    导入
                  </button>
                </Show>
                <button
                  class="btn-ghost sm"
                  type="button"
                  onClick={() =>
                    askInChat(
                      newMcpPrompt(scope(), targetFeatures().mcpStdio, targetFeatures().mcpHttp),
                    )
                  }
                >
                  新增
                </button>
              </>
            }
          />

          <Show when={d().error}>{(e) => <p class="settings-notices bad">{e()}</p>}</Show>

          <Show when={isEmpty()}>
            <Section>
              {/* 页面只保留顶部一组「导入」「新增」动作，空态框不重复放置按钮。 */}
              <EmptyBox label="暂无服务" />
            </Section>
          </Show>

          <Show when={servers().length > 0}>
            <Section {...(hasUnconnected() ? { title: '已连接' } : {})}>
              <div class="entry-list">
                <For each={servers()}>
                  {(s) => (
                    <EntryCard
                      name={s.name}
                      desc={`${s.tools.length} 个工具 · MCP ${s.protocolVersion}`}
                      actions={
                        <DeleteButton
                          name={s.name}
                          disabled={busy()}
                          onDelete={() => void remove(s.name, s.scope)}
                        />
                      }
                    >
                      <Show when={s.tools.length > 0}>
                        <div class="entry-extra">
                          <For each={s.tools}>{(t) => <code>{t.name}</code>}</For>
                        </div>
                      </Show>
                      {/* server 声明而本仓库未实现的能力。不显示时，已连接却没有工具
                        将成为无法查明原因的现象。 */}
                      <Show when={s.unsupported.length > 0}>
                        <div class="entry-extra bad">
                          该 server 还声明了 {s.unsupported.join(' / ')}，QyWork 未实现，
                          这些能力不会生效
                        </div>
                      </Show>
                      <For each={failuresOf(s.name)}>
                        {(f) => <div class="entry-extra bad">{f.reason}</div>}
                      </For>
                    </EntryCard>
                  )}
                </For>
              </div>
            </Section>
          </Show>

          <Show when={hasUnconnected()}>
            <Section title="未连接">
              <div class="entry-list">
                <For each={unconnected()}>
                  {(c) => (
                    <EntryCard
                      name={c.name}
                      {...(c.pendingCommand ? { desc: c.pendingCommand } : {})}
                      actions={
                        <DeleteButton
                          name={c.name}
                          disabled={busy()}
                          onDelete={() => void remove(c.name, c.scope)}
                        />
                      }
                    >
                      <Show when={c.pendingCommand}>
                        <div class="entry-extra bad">未启用</div>
                      </Show>
                      <Show when={!c.pendingCommand && c.disabled}>
                        <div class="entry-extra">已停用</div>
                      </Show>
                      <For each={c.reasons}>
                        {(reason) => <div class="entry-extra bad">{reason}</div>}
                      </For>
                    </EntryCard>
                  )}
                </For>
                <For each={orphanFailures()}>
                  {(f) => (
                    <EntryCard name={f.server}>
                      <div class="entry-extra bad">{f.reason}</div>
                    </EntryCard>
                  )}
                </For>
              </div>
            </Section>
          </Show>

          <Show when={error()}>{(e) => <p class="settings-notices bad">{e()}</p>}</Show>
        </>
      )}
    </Show>
  )
}
