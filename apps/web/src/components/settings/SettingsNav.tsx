import { createEffect, For, type JSX, on, onCleanup, onMount } from 'solid-js'
import { targetFeatures } from '../../lib/store/devices.ts'
import { narrowScreen, type SettingsPage, setSettingsPage } from '../../lib/store/index.ts'
import {
  IconActivity,
  IconBrain,
  IconCanvas,
  IconClock,
  IconPackage,
  IconPlug,
  IconSettings,
  IconShield,
  IconSkillSolid,
  IconTerminal,
  IconUsers,
} from '../Icons.tsx'
import { settingsAvailable, shownSettingsPage } from './pages.ts'

/**
 * 设置的类目导航。弹窗负责关闭入口，类目栏只切换页面。
 *
 * 分两组，以分隔线隔开，判据是该页用于查看还是用于配置：
 * 上组回答「这个 agent 是什么、花费多少」：外观、使用的模型、由哪些模块组成、
 * 累计用量；「用量」页只读。下组每一项是一个模块的设置页，
 * 均包含实际可用的表单。
 *
 * 不要按「这台机器如何运行 / agent 具备什么」分类，该界线无法区分：
 * 「权限与沙箱」同时属于两类，而上组的「模块」与下组的 MCP、插件都提供工具。
 * 「手机接入」不在设置中：远程访问依赖账号，放在账号窗口里。
 */
interface Item {
  id: SettingsPage
  label: string
  icon: (p: { size?: number; class?: string }) => JSX.Element
  /** 只有同一语义跨界面复用、且必须锁定同一明度时才填。 */
  iconClass?: string
  /** 页头的边界说明（B7：只写界面上别处没有的内容）。没有时省略。 */
  desc?: string
}

const GROUPS: Item[][] = [
  [
    { id: 'general', label: '通用', icon: IconSettings },
    // 两页都只涉及自行添加的接口：账号的积分消耗在账号弹窗中按云端统计，不计入这两页。
    {
      id: 'models',
      label: '模型',
      icon: IconPackage,
      desc: '自行添加的接口，消耗计入「用量」，不计入账号积分',
    },
    // 用量紧随模型：先选择模型，再查看其花费。
    {
      id: 'usage',
      label: '用量',
      icon: IconActivity,
      desc: '只统计自行添加的接口；账号积分的消耗在账号中查看',
    },
    { id: 'modules', label: '模块', icon: IconCanvas },
  ],
  [
    {
      id: 'access',
      label: '权限',
      icon: IconShield,
      // 只说明目录：凭证剥离与模式无关，两种模式行为相同（CLAUDE.md E）。
      desc: '「完全访问」模式不限制目录',
    },
    { id: 'memory', label: '记忆', icon: IconBrain, desc: '索引随每轮请求发送，正文按需读取' },
    {
      id: 'skills',
      label: '技能',
      icon: IconSkillSolid,
      iconClass: 'settings-nav-skill-icon',
      desc: '按需加载的操作步骤：索引随每轮请求发送，正文按需读取',
    },
    {
      id: 'mcp',
      label: 'MCP',
      icon: IconTerminal,
      desc: '为模型接入外部工具',
    },
    {
      id: 'plugins',
      label: '插件',
      icon: IconPlug,
      desc: '为模型提供工具，全局安装对所有项目生效，重启后加载',
    },
    { id: 'schedules', label: '定时任务', icon: IconClock },
    { id: 'team', label: 'Agent Team', icon: IconUsers, desc: '多角色编排，作用域为当前项目' },
  ],
]

/**
 * 页面的名称与边界说明。导航与页头共用这张表：复制为两份时，改名时必然遗漏一处。
 * 没有说明的页面返回空串，页头将其视为假值，不渲染空的说明区域。
 */
export function pageMeta(id: SettingsPage | null): { label: string; desc: string } {
  const hit = GROUPS.flat().find((i) => i.id === id)
  const desc = id === 'access' && !targetFeatures().fullAccess ? '' : (hit?.desc ?? '')
  return { label: hit?.label ?? '', desc }
}

export function SettingsNav() {
  let nav!: HTMLElement
  // 窄屏以当前类目代替标题，跨页跳转或屏幕旋转后须保持该项可见。
  const revealCurrent = () => {
    if (narrowScreen()) {
      nav.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }
  createEffect(on(shownSettingsPage, revealCurrent))
  onMount(() => {
    const observer = new ResizeObserver(revealCurrent)
    observer.observe(nav)
    onCleanup(() => observer.disconnect())
  })

  return (
    <nav class="settings-nav" ref={nav}>
      <For each={GROUPS.filter((group) => group.some(({ id }) => settingsAvailable(id)))}>
        {(group, i) => (
          <ul class="nav-list" classList={{ 'nav-group-split': i() > 0 }}>
            <For each={group.filter(({ id }) => settingsAvailable(id))}>
              {(item) => (
                <li>
                  <button
                    class="nav-item"
                    classList={{ active: shownSettingsPage() === item.id }}
                    aria-current={shownSettingsPage() === item.id ? 'page' : undefined}
                    type="button"
                    onClick={() => setSettingsPage(item.id)}
                  >
                    <item.icon
                      size={15}
                      class={`settings-nav-icon settings-nav-icon-${item.id}${item.iconClass ? ` ${item.iconClass}` : ''}`}
                    />
                    {item.label}
                  </button>
                </li>
              )}
            </For>
          </ul>
        )}
      </For>
    </nav>
  )
}
