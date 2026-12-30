/**
 * 图标集。
 *
 * 自行绘制而不使用图标库，目的是统一以下三条规则；套用现成图标库时这三条通常无法同时满足：
 *
 * 1. **统一 24 网格、1.5 描边、round 端点与拐角。** 「圆润」通过
 *    `stroke-linecap/linejoin: round` 这一结构属性实现，而不是给容器加圆角。
 *    描边取 1.5：本界面采用细线风格（1px 描边、1px 分隔线），2.0 的图标在其中
 *    显得偏重，且在 13px 显示尺寸下过粗的线条会在拐角处粘连。
 * 2. **描边不随尺寸缩放**（`vector-effect: non-scaling-stroke`），
 *    16px 与 20px 下视觉粗细一致。
 * 3. **颜色恒为 currentColor**，由父级文字颜色决定，不在图标中硬编码颜色。
 */

import type { JSX } from 'solid-js'

interface IconProps {
  size?: number
  /** 线宽（屏幕像素）。默认 1.5。 */
  stroke?: number | undefined
  class?: string
  style?: JSX.CSSProperties
}

function Svg(props: IconProps & { children: JSX.Element; label?: string }) {
  return (
    <svg
      width={props.size ?? 16}
      height={props.size ?? 16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={props.stroke ?? 1.5}
      stroke-linecap="round"
      stroke-linejoin="round"
      vector-effect="non-scaling-stroke"
      class={props.class}
      style={props.style}
      aria-hidden={props.label ? undefined : true}
      aria-label={props.label}
      role={props.label ? 'img' : undefined}
    >
      {props.children}
    </svg>
  )
}

/**
 * 补全菜单的分类标记。
 *
 * 这一组有意不采用上方的细线风格：它们不是普通操作按钮，而是在一列相似结果中帮助
 * 用户快速区分技能、MCP 与插件的标识。小尺寸下实心轮廓比脑形、插头等
 * 细节繁多的线稿更易辨认，也不会把「技能」误读为「记忆」。
 */
function SolidSvg(props: IconProps & { children: JSX.Element; label?: string }) {
  return (
    <svg
      width={props.size ?? 16}
      height={props.size ?? 16}
      viewBox="0 0 24 24"
      fill="currentColor"
      class={props.class}
      style={props.style}
      aria-hidden={props.label ? undefined : true}
      aria-label={props.label}
      role={props.label ? 'img' : undefined}
    >
      {props.children}
    </svg>
  )
}

/** 技能：表示能力的闪光图形，不复用脑形的记忆图标。 */
export const IconSkillSolid = (p: IconProps) => (
  <SolidSvg {...p}>
    <path d="M11.9 2.4c.8 4.8 2.8 6.9 7.7 7.7-4.9.8-6.9 3-7.7 8-.8-5-2.8-7.2-7.7-8 4.9-.8 6.9-2.9 7.7-7.7Z" />
    <path d="M19.1 15.2c.3 2 1.2 2.9 3.1 3.2-1.9.3-2.8 1.2-3.1 3.2-.3-2-1.1-2.9-3.1-3.2 2-.3 2.8-1.2 3.1-3.2Z" />
  </SolidSvg>
)

/** MCP：三个已连接的能力节点。 */
export const IconMcpSolid = (p: IconProps) => (
  <SolidSvg {...p}>
    <path d="M10.5 6.3h3v8h-3zM6.8 9.4h10.4v3H6.8z" />
    <circle cx="12" cy="5" r="3" />
    <circle cx="5.5" cy="13.5" r="3" />
    <circle cx="18.5" cy="13.5" r="3" />
  </SolidSvg>
)

/** 插件：实心拼图块。 */
export const IconPluginSolid = (p: IconProps) => (
  <SolidSvg {...p}>
    <path d="M4 4h6.1a2.4 2.4 0 1 0 3.8 0H20v6.1a2.4 2.4 0 1 1 0 3.8V20h-6.1a2.4 2.4 0 1 1-3.8 0H4v-6.1a2.4 2.4 0 1 0 0-3.8V4Z" />
  </SolidSvg>
)

/**
 * 新建会话。
 *
 * 采用「缺一角的方框 + 一支笔」，不采用「对话气泡 + 加号」：
 * 气泡表示阅读（一条已存在的消息），叠加加号表达的是「增加一条消息」；
 * 而该按钮的语义是「开始撰写新内容」。它还需与旁边的 `⋯` 同为线性笔画：
 * 气泡的实心闭合轮廓在 14px 下明显更重。
 */
export const IconNewChat = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12.5 4.8H7.2A2.7 2.7 0 0 0 4.5 7.5v9.3a2.7 2.7 0 0 0 2.7 2.7h9.3a2.7 2.7 0 0 0 2.7-2.7v-5.3" />
    <path d="M17.1 3.9a1.9 1.9 0 0 1 2.7 2.7l-7.4 7.4-3.4.7.7-3.4z" />
  </Svg>
)

/* ── 窗口按钮 ──
   有意绘制得比其他图标更细、更小：它们代替系统级控件，
   按 Windows 的外观应为 1px 细线，与 UI 图标的 1.5 描边不属于同一风格。 */
export const IconWinMin = (p: IconProps) => (
  <svg width={p.size ?? 10} height={p.size ?? 10} viewBox="0 0 10 10" aria-hidden="true">
    <path d="M0 5h10" stroke="currentColor" stroke-width="1" />
  </svg>
)

export const IconWinMax = (p: IconProps & { restore?: boolean }) => (
  <svg
    width={p.size ?? 10}
    height={p.size ?? 10}
    viewBox="0 0 10 10"
    fill="none"
    aria-hidden="true"
  >
    {p.restore ? (
      <>
        <rect x="0.5" y="2.5" width="7" height="7" stroke="currentColor" stroke-width="1" />
        <path d="M2.5 2.5V0.5h7v7h-2" stroke="currentColor" stroke-width="1" />
      </>
    ) : (
      <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" stroke-width="1" />
    )}
  </svg>
)

export const IconWinClose = (p: IconProps) => (
  <svg width={p.size ?? 10} height={p.size ?? 10} viewBox="0 0 10 10" aria-hidden="true">
    <path d="M0 0l10 10M10 0L0 10" stroke="currentColor" stroke-width="1" />
  </svg>
)

export const IconMic = (p: IconProps) => (
  <Svg {...p}>
    <rect x="9" y="3" width="6" height="10" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0" />
    <path d="M12 17.5V21" />
  </Svg>
)

export const IconActivity = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3 12h3.5l2.5-7 4 14 2.5-7H21" />
  </Svg>
)

export const IconBrain = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.5 4.5a2.6 2.6 0 0 0-2.6 2.6 2.6 2.6 0 0 0-1.4 4.6 2.7 2.7 0 0 0 1.6 4.5A2.6 2.6 0 0 0 12 18V6.9a2.4 2.4 0 0 0-2.5-2.4z" />
    <path d="M14.5 4.5a2.6 2.6 0 0 1 2.6 2.6 2.6 2.6 0 0 1 1.4 4.6 2.7 2.7 0 0 1-1.6 4.5A2.6 2.6 0 0 1 12 18" />
  </Svg>
)

export const IconClock = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8" />
    <path d="M12 7.5V12l3 1.8" />
  </Svg>
)

/** 目标：靶心。不要改为旗帜：旗帜在本界面中已表示「标记」。 */
export const IconTarget = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8" />
    <circle cx="12" cy="12" r="3.4" />
  </Svg>
)

export const IconBranch = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="7" cy="5.5" r="2.2" />
    <circle cx="7" cy="18.5" r="2.2" />
    <circle cx="17" cy="9.5" r="2.2" />
    <path d="M7 7.7v8.6" />
    <path d="M17 11.7c0 3.2-2.4 4.6-5.2 5.1" />
  </Svg>
)

export const IconGlobe = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8.2" />
    <path d="M3.8 12h16.4" />
    <path d="M12 3.8c2.1 2.3 3.2 5.2 3.2 8.2s-1.1 5.9-3.2 8.2c-2.1-2.3-3.2-5.2-3.2-8.2s1.1-5.9 3.2-8.2z" />
  </Svg>
)

/**
 * 首页：账号窗口中打开官网。
 * 底边在 y = 19.6，与相邻退出图标的底边相同；屋顶尖比退出图标的上边（4.4）高 1，尖顶的笔画少，
 * 与平直的上边同高时显得矮。按笔画重心对齐会使两者的底边相差约 1px，看起来一高一低。
 */
export const IconHome = (p: IconProps) => (
  <Svg {...p}>
    <path d="M3.8 10.4 12 3.4l8.2 7" />
    <path d="M5.9 8.6v9.2a1.8 1.8 0 0 0 1.8 1.8h8.6a1.8 1.8 0 0 0 1.8-1.8V8.6" />
    <path d="M10 19.6v-4.4a2 2 0 0 1 4 0v4.4" />
  </Svg>
)

/**
 * 铃铛：账号窗口中的公告，与相邻的首页、退出图标（上边 4.4、底边 19.6）同排。
 * 钟顶与两者的上边同高；钟口在 18.1，比两者的底边高约 1px，铃舌比底边低约 1px。
 * 两个极端都显得不齐：钟口与底边同高时铃舌整个伸到下方，铃铛偏低；
 * 铃舌收进底边以内时钟口高出约 2px，铃铛偏高。
 */
export const IconBell = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.6 9.5a5.4 5.4 0 1 1 10.8 0c0 5.9 2.2 8.6 2.2 8.6H4.4s2.2-2.7 2.2-8.6z" />
    <path d="M10.4 20.6a1.8 1.8 0 0 0 3.2 0" />
  </Svg>
)

/** 客服耳麦：头梁、两侧耳罩与麦克风。 */
export const IconHeadset = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.6 14.2V12a7.4 7.4 0 0 1 14.8 0v2.2" />
    <rect x="3.6" y="13.2" width="3.8" height="5.4" rx="1.6" />
    <rect x="16.6" y="13.2" width="3.8" height="5.4" rx="1.6" />
    <path d="M18.5 18.6v.3a2.4 2.4 0 0 1-2.4 2.4h-3" />
  </Svg>
)

export const IconPackage = (p: IconProps) => (
  <Svg {...p}>
    <path d="M20 8.4v7.2a2 2 0 0 1-1.05 1.76l-6 3.2a2 2 0 0 1-1.9 0l-6-3.2A2 2 0 0 1 4 15.6V8.4a2 2 0 0 1 1.05-1.76l6-3.2a2 2 0 0 1 1.9 0l6 3.2A2 2 0 0 1 20 8.4z" />
    <path d="M4.3 7.5 12 11.6l7.7-4.1M12 11.6V20.4" />
  </Svg>
)

/** 四格：创作广场的入口。 */
export const IconGrid = (p: IconProps) => (
  <Svg {...p}>
    <rect x="4" y="4" width="6.5" height="6.5" rx="1.6" />
    <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6" />
    <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6" />
    <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6" />
  </Svg>
)

/** 宠物：一个脚掌与四个趾垫。 */
export const IconPaw = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 12.2c-2.6 0-5.2 3.2-5.2 5.4 0 1.5 1.2 2.4 2.6 2.4 1 0 1.6-.5 2.6-.5s1.6.5 2.6.5c1.4 0 2.6-.9 2.6-2.4 0-2.2-2.6-5.4-5.2-5.4Z" />
    <circle cx="5.2" cy="10.6" r="1.7" />
    <circle cx="9" cy="6.4" r="1.8" />
    <circle cx="15" cy="6.4" r="1.8" />
    <circle cx="18.8" cy="10.6" r="1.7" />
  </Svg>
)

/** 皮肤：调色板与四个色点。 */
export const IconPalette = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3.6c-4.7 0-8.5 3.6-8.5 8.2s3.6 8.6 8 8.6c1.1 0 1.8-.7 1.8-1.6 0-.5-.2-.9-.5-1.2-.3-.4-.5-.8-.5-1.2 0-.9.7-1.6 1.6-1.6h2.1c2.4 0 4.5-2 4.5-4.4 0-3.9-3.8-6.8-8.5-6.8Z" />
    <circle cx="7.6" cy="11.6" r="1" fill="currentColor" stroke="none" />
    <circle cx="9.6" cy="7.8" r="1" fill="currentColor" stroke="none" />
    <circle cx="14" cy="7.2" r="1" fill="currentColor" stroke="none" />
    <circle cx="17.2" cy="10" r="1" fill="currentColor" stroke="none" />
  </Svg>
)

export const IconSearch = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="10.8" cy="10.8" r="6.3" />
    <path d="m15.4 15.4 4.6 4.6" />
  </Svg>
)

export const IconPlug = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9 3.8v4.4M15 3.8v4.4" />
    <path d="M6.6 8.2h10.8v3.6a5.4 5.4 0 0 1-10.8 0z" />
    <path d="M12 17.2v3" />
  </Svg>
)

export const IconFolder = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 7.6A2.6 2.6 0 0 1 6.6 5h2.5a2 2 0 0 1 1.5.7l1 1.2h5.8A2.6 2.6 0 0 1 20 9.5v6.9A2.6 2.6 0 0 1 17.4 19H6.6A2.6 2.6 0 0 1 4 16.4z" />
  </Svg>
)

export const IconFile = (p: IconProps) => (
  <Svg {...p}>
    <path d="M13.4 3.8H7.6A2.6 2.6 0 0 0 5 6.4v11.2a2.6 2.6 0 0 0 2.6 2.6h8.8a2.6 2.6 0 0 0 2.6-2.6V9.2z" />
    <path d="M13.4 3.8v3.8a1.6 1.6 0 0 0 1.6 1.6H19" />
  </Svg>
)

/* 文件树工具条的四个图标。加号一律绘制在右下角，与图形主体分开：叠加在中间时，
   14px 下加号的两笔会与文件夹的折角粘连。 */
export const IconFilePlus = (p: IconProps) => (
  <Svg {...p}>
    <path d="M13.4 3.8H7.6A2.6 2.6 0 0 0 5 6.4v11.2a2.6 2.6 0 0 0 2.6 2.6h4" />
    <path d="M13.4 3.8v3.8a1.6 1.6 0 0 0 1.6 1.6H19v3" />
    <path d="M15.6 17.4h4.8M18 15v4.8" />
  </Svg>
)

export const IconFolderPlus = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 7.6A2.6 2.6 0 0 1 6.6 5h2.5a2 2 0 0 1 1.5.7l1 1.2h5.8A2.6 2.6 0 0 1 20 9.5v2M4 9.5v6.9A2.6 2.6 0 0 0 6.6 19h5.4" />
    <path d="M15.6 17.4h4.8M18 15v4.8" />
  </Svg>
)

/** 撤销：向左回转的箭头。 */
export const IconUndo = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9 14 4 9l5-5" />
    <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
  </Svg>
)

/** 重做：`IconUndo` 的镜像。 */
export const IconRedo = (p: IconProps) => (
  <Svg {...p}>
    <path d="m15 14 5-5-5-5" />
    <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
  </Svg>
)

export const IconRefresh = (p: IconProps) => (
  <Svg {...p}>
    <path d="M19.6 11.2a7.6 7.6 0 1 0-2.3 5.6" />
    <path d="M19.6 5.6v5.6h-5.2" />
  </Svg>
)

/** 全部折叠：两条向内合拢的箭头。与 `IconExpand` 的对角箭头含义不同：
    后者表示「面板放大 / 还原」，本图标表示「收起文件树」。 */
export const IconCollapseAll = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 4.8l4 4 4-4" />
    <path d="M8 19.2l4-4 4 4" />
    <path d="M4.8 12h14.4" />
  </Svg>
)

export const IconTerminal = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3.2" y="4.6" width="17.6" height="14.8" rx="3.2" />
    <path d="M7.6 9.6 10.4 12l-2.8 2.4M12.8 14.8h3.6" />
  </Svg>
)

/** 电脑：显示器与底座。 */
export const IconComputer = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3.2" y="4.4" width="17.6" height="11.8" rx="2.2" />
    <path d="M12 16.2v3.6M8.4 19.8h7.2" />
  </Svg>
)

/** 手机：机身与底部的指示条。 */
export const IconPhone = (p: IconProps) => (
  <Svg {...p}>
    <rect x="6.6" y="2.8" width="10.8" height="18.4" rx="2.6" />
    <path d="M10.8 18h2.4" />
  </Svg>
)

/** 键盘：键位与空格键。 */
export const IconKeyboard = (p: IconProps) => (
  <Svg {...p}>
    <rect x="2.8" y="6" width="18.4" height="12" rx="2.4" />
    <path d="M6.8 10h.01M10.4 10h.01M13.6 10h.01M17.2 10h.01M8.4 14.4h7.2" />
  </Svg>
)

/** 无限画布：一个画框，四角向外延伸，表示边界之外仍有内容。 */
export const IconCanvas = (p: IconProps) => (
  <Svg {...p}>
    <rect x="7.2" y="7.2" width="9.6" height="9.6" rx="1.6" />
    <path d="M4 7.2V4h3.2M16.8 4H20v3.2M20 16.8V20h-3.2M7.2 20H4v-3.2" />
  </Svg>
)

/** 画布节点的类别：图片、视频、音频、Art。 */
export const IconImage = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
    <path d="M4 17l5-5 4 4 3-3 4 4" />
  </Svg>
)

export const IconVideo = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3.5" y="5" width="17" height="14" rx="3" />
    <path d="M10.5 9.5v5l4-2.5z" />
  </Svg>
)

export const IconAudio = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2" />
  </Svg>
)

/** Art：由代码绘制的页面，一个画框中的一对尖括号。 */
export const IconArt = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
    <path d="M9.5 9.5 7 12l2.5 2.5M14.5 9.5 17 12l-2.5 2.5" />
  </Svg>
)

/** 下载：对称的向下箭头指向横线，避免 U 形托盘使视觉重心偏低。 */
export const IconDownload = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 4.5v10M8.2 10.8 12 14.6l3.8-3.8" />
    <path d="M5 19.5h14" />
  </Svg>
)

export const IconUpload = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 15.5v-11M8.2 8.3 12 4.5l3.8 3.8" />
    <path d="M5 19.5h14" />
  </Svg>
)

/** 窄屏顶栏的侧栏开关：三条横线。 */
export const IconMenu = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.5 7h15M4.5 12h15M4.5 17h15" />
  </Svg>
)

const CHEVRON: Record<'down' | 'up' | 'right' | 'left', string> = {
  down: 'M5.6 9.5 12 16l6.4-6.5',
  up: 'M5.6 14.5 12 8l6.4 6.5',
  right: 'M9.5 5.6 16 12l-6.5 6.4',
  left: 'M14.5 5.6 8 12l6.5 6.4',
}
export const IconChevron = (p: IconProps & { dir?: 'down' | 'up' | 'right' | 'left' }) => (
  <Svg {...p}>
    <path d={CHEVRON[p.dir ?? 'down']} />
  </Svg>
)

export const IconSend = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.4 12h15.2M13.2 5.6 19.6 12l-6.4 6.4" />
  </Svg>
)

export const IconStop = (p: IconProps) => (
  <Svg {...p}>
    <rect x="6.4" y="6.4" width="11.2" height="11.2" rx="2.8" fill="currentColor" stroke="none" />
  </Svg>
)

/** 时间线：一条刻度及其下方排列的两段片段。 */
export const IconTimeline = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
    <path d="M3.5 9h17M8 4.5V9M16 4.5V9" />
    <path d="M7 13.5h4.5M13.5 13.5H17M7 16h7" />
  </Svg>
)

export const IconPlay = (p: IconProps) => (
  <Svg {...p}>
    <path d="M8 5.6v12.8L18.4 12z" fill="currentColor" />
  </Svg>
)

export const IconPause = (p: IconProps) => (
  <Svg {...p}>
    <rect x="6.8" y="5.6" width="3.2" height="12.8" rx="1" fill="currentColor" stroke="none" />
    <rect x="14" y="5.6" width="3.2" height="12.8" rx="1" fill="currentColor" stroke="none" />
  </Svg>
)

export const IconVolume = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.5 9.5v5h3.2l4.3 3.6V5.9L7.7 9.5z" />
    <path d="M15.5 9.2a4 4 0 0 1 0 5.6M18.3 6.6a7.6 7.6 0 0 1 0 10.8" />
  </Svg>
)

export const IconVolumeOff = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.5 9.5v5h3.2l4.3 3.6V5.9L7.7 9.5z" />
    <path d="m15.6 9.6 4.8 4.8M20.4 9.6l-4.8 4.8" />
  </Svg>
)

export const IconPlus = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 5.6v12.8M5.6 12h12.8" />
  </Svg>
)

/** 溢出菜单。三点横排：竖排在该栏中会与滚动条重叠在同一条视觉竖线上。 */
export const IconMore = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
  </Svg>
)

/** 重命名：一支笔。不带方框：带方框的是 `IconNewChat`，两者在同一栏中同时出现。 */
export const IconPencil = (p: IconProps) => (
  <Svg {...p}>
    <path d="M16.8 3.9a1.9 1.9 0 0 1 2.7 2.7L9.4 16.7l-3.6.8.8-3.6z" />
    <path d="M5 20.1h14" />
  </Svg>
)

/** 置顶。图钉向左上倾斜，与「固定在顶部」的动作方向一致。 */
export const IconPin = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.5 4.5 19.5 14.5M14 4l6 6M8.4 10.1l-3 3a1 1 0 0 0 0 1.4l4.1 4.1a1 1 0 0 0 1.4 0l3-3" />
    <path d="M5 19l3.2-3.2" />
  </Svg>
)

/** 归档：一个盖子与一只箱子。不使用向下箭头：向下箭头会被理解为「下载」。 */
export const IconArchive = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 5.6h16v3.2H4z" />
    <path d="M5.4 8.8h13.2v8a1.6 1.6 0 0 1-1.6 1.6H7a1.6 1.6 0 0 1-1.6-1.6z" />
    <path d="M10.2 12.4h3.6" />
  </Svg>
)

/** 删除：垃圾桶。与关闭用的 `IconX` 分开，避免把移除数据理解为关闭浮层。 */
export const IconTrash = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 6h16" />
    <path d="M9 6V4h6v2" />
    <path d="m18 6-1 14H7L6 6" />
    <path d="M10 10v6M14 10v6" />
  </Svg>
)

/** 在文件管理器中打开：文件夹与一支斜向外的箭头。 */
export const IconFolderOpen = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 16.4V7.6A2.6 2.6 0 0 1 6.6 5h2.5a2 2 0 0 1 1.5.7l1 1.2h2.6" />
    <path d="M4 16.4A2.6 2.6 0 0 0 6.6 19h10.8a2.6 2.6 0 0 0 2.6-2.6v-4.9" />
    <path d="M14.6 9.4H20V4M20 4l-5.6 5.6" />
  </Svg>
)

export const IconCheck = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5.2 12.6 9.6 17l9.2-10" />
  </Svg>
)

export const IconX = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.4 6.4l11.2 11.2M17.6 6.4 6.4 17.6" />
  </Svg>
)

/** 剪断：画布连线中点的断开按钮。 */
export const IconScissors = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="6.5" cy="6.5" r="2.8" />
    <circle cx="6.5" cy="17.5" r="2.8" />
    <path d="M8.8 8.3 19.5 17M8.8 15.7 19.5 7" />
  </Svg>
)

export const IconShield = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3.6 5.6 6v6c0 4 2.6 7.2 6.4 8.4 3.8-1.2 6.4-4.4 6.4-8.4V6z" />
    <path d="M9.4 12.2 11.4 14.2l3.4-3.8" />
  </Svg>
)

export const IconEye = (p: IconProps) => (
  <Svg {...p}>
    <path d="M2.8 12S6.6 5.8 12 5.8 21.2 12 21.2 12 17.4 18.2 12 18.2 2.8 12 2.8 12z" />
    <circle cx="12" cy="12" r="2.8" />
  </Svg>
)

export const IconPanel = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="4.4" width="18" height="15.2" rx="2.4" />
    <path d="M14.6 4.4v15.2" />
  </Svg>
)

/**
 * 面板放大 / 还原。两支对角箭头：朝外表示「占满」，朝内表示「还原」。
 *
 * 不使用方框类图标：它与顶栏的 `IconPanel`（开合面板）形状相近，两个按钮并排时
 * 会被误读为同一操作的两种表示。
 */
export const IconExpand = (p: IconProps & { collapse?: boolean }) => (
  <Svg {...p}>
    {p.collapse ? (
      <>
        <path d="M14 10h5.5M14 10V4.5M14 10l6-6" />
        <path d="M10 14H4.5M10 14v5.5M10 14l-6 6" />
      </>
    ) : (
      <>
        <path d="M14 4.5h5.5V10M19.5 4.5 13.5 10.5" />
        <path d="M10 19.5H4.5V14M4.5 19.5l6-6" />
      </>
    )}
  </Svg>
)

export const IconUsers = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="9" cy="8.2" r="3.2" />
    <path d="M3.4 19.4c0-3 2.5-4.8 5.6-4.8s5.6 1.8 5.6 4.8" />
    <path d="M16.2 5.4a3.2 3.2 0 0 1 0 5.9" />
    <path d="M17.6 14.9c2.1.5 3.4 1.9 3.4 4.5" />
  </Svg>
)

export const IconUser = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="8.2" r="3.4" />
    <path d="M5.4 19.6c0-3.2 2.9-5.1 6.6-5.1s6.6 1.9 6.6 5.1" />
  </Svg>
)

/** 退出：与 `IconPanel` 同样的圆角框，右侧留口供箭头穿出。只有半边括号时笔画太少，在同一线宽下显得细弱。 */
export const IconLogOut = (p: IconProps) => (
  <Svg {...p}>
    <path d="M14.5 8V6.8a2.4 2.4 0 0 0-2.4-2.4H6.4A2.4 2.4 0 0 0 4 6.8v10.4a2.4 2.4 0 0 0 2.4 2.4h5.7a2.4 2.4 0 0 0 2.4-2.4V16" />
    <path d="M9.5 12h11" />
    <path d="M17.3 8.8 20.5 12l-3.2 3.2" />
  </Svg>
)

export const IconSettings = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="3.1" />
    <path d="M19.2 14.6a1.6 1.6 0 0 0 .32 1.76l.06.06a1.9 1.9 0 1 1-2.7 2.7l-.06-.06a1.6 1.6 0 0 0-1.76-.32 1.6 1.6 0 0 0-.97 1.47v.17a1.9 1.9 0 1 1-3.8 0v-.09a1.6 1.6 0 0 0-1.05-1.47 1.6 1.6 0 0 0-1.76.32l-.06.06a1.9 1.9 0 1 1-2.7-2.7l.06-.06a1.6 1.6 0 0 0 .32-1.76 1.6 1.6 0 0 0-1.47-.97H3.4a1.9 1.9 0 1 1 0-3.8h.09a1.6 1.6 0 0 0 1.47-1.05 1.6 1.6 0 0 0-.32-1.76l-.06-.06a1.9 1.9 0 1 1 2.7-2.7l.06.06a1.6 1.6 0 0 0 1.76.32h.08a1.6 1.6 0 0 0 .97-1.47V3.4a1.9 1.9 0 1 1 3.8 0v.09a1.6 1.6 0 0 0 .97 1.47 1.6 1.6 0 0 0 1.76-.32l.06-.06a1.9 1.9 0 1 1 2.7 2.7l-.06.06a1.6 1.6 0 0 0-.32 1.76v.08a1.6 1.6 0 0 0 1.47.97h.17a1.9 1.9 0 1 1 0 3.8h-.09a1.6 1.6 0 0 0-1.47.97z" />
  </Svg>
)

export const IconSpinner = (p: IconProps) => (
  <Svg {...p} class={`icon-spin ${p.class ?? ''}`}>
    <path d="M12 4.2v3.2" opacity="1" />
    <path d="M12 16.6v3.2" opacity="0.35" />
    <path d="M4.2 12h3.2" opacity="0.55" />
    <path d="M16.6 12h3.2" opacity="0.85" />
    <path d="m6.5 6.5 2.3 2.3" opacity="0.75" />
    <path d="m15.2 15.2 2.3 2.3" opacity="0.45" />
    <path d="m17.5 6.5-2.3 2.3" opacity="0.95" />
    <path d="m8.8 15.2-2.3 2.3" opacity="0.3" />
  </Svg>
)

// ── 运行面板：卡片标题、读数项与上下文分组 ──

/** 本会话的费用与用量：两枚叠放的硬币。 */
export const IconCoins = (p: IconProps) => (
  <Svg {...p}>
    <ellipse cx="9.5" cy="7" rx="5.5" ry="2.5" />
    <path d="M4 7v3.5c0 1.4 2.5 2.5 5.5 2.5S15 11.9 15 10.5V7" />
    <path d="M4 10.5V14c0 1.4 2.5 2.5 5.5 2.5" />
    <ellipse cx="14.5" cy="14.5" rx="5.5" ry="2.5" />
    <path d="M9 14.5V18c0 1.4 2.5 2.5 5.5 2.5S20 19.4 20 18v-3.5" />
  </Svg>
)

/** 逐请求趋势：底线上三根柱。 */
export const IconChartBars = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 20h16" />
    <rect x="5.5" y="11" width="3" height="6" rx="1" />
    <rect x="10.5" y="5" width="3" height="12" rx="1" />
    <rect x="15.5" y="8.5" width="3" height="8.5" rx="1" />
  </Svg>
)

/** 上下文构成：三层叠放。 */
export const IconLayers = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 4 3.5 8.5 12 13l8.5-4.5z" />
    <path d="m3.5 12.5 8.5 4.5 8.5-4.5" />
    <path d="m3.5 16.5 8.5 4.5 8.5-4.5" />
  </Svg>
)

/** 清单：三行前各有一个圆点。 */
export const IconRows = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9.5 7H20M9.5 12H20M9.5 17H20" />
    <circle cx="5" cy="7" r="0.8" />
    <circle cx="5" cy="12" r="0.8" />
    <circle cx="5" cy="17" r="0.8" />
  </Svg>
)

/** 轮次：首尾相接的两段箭头。 */
export const IconLoop = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.5 12a7.5 7.5 0 0 1 12.8-5.3L19.5 9" />
    <path d="M19.5 4.5V9H15" />
    <path d="M19.5 12a7.5 7.5 0 0 1-12.8 5.3L4.5 15" />
    <path d="M4.5 19.5V15H9" />
  </Svg>
)

/** 历史消息：对话气泡。 */
export const IconChat = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 5h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-6.5L7 19.5V16H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" />
  </Svg>
)

/** 执行记录：两行已完成的勾选与一行待执行。 */
export const IconSteps = (p: IconProps) => (
  <Svg {...p}>
    <path d="m4 6.5 1.5 1.5L8 5.5" />
    <path d="M11 7h9" />
    <path d="m4 12.5 1.5 1.5L8 11.5" />
    <path d="M11 13h9" />
    <path d="M11 19h9" />
    <circle cx="6" cy="19" r="0.8" />
  </Svg>
)

/** 工具结果：窗口中的一段输出。不要改用 `IconTerminal`：后者表示执行命令。 */
export const IconOutput = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3.5" y="5" width="17" height="14" rx="2.4" />
    <path d="M7.5 10h9M7.5 14h5" />
  </Svg>
)

/** 工具定义：扳手。 */
export const IconWrench = (p: IconProps) => (
  <Svg {...p}>
    <path d="M13.8 10.2 5 19" />
    <path d="M19.6 7.6a4 4 0 1 1-3.2-3.2" />
    <path d="M16.4 4.4v3.2h3.2" />
  </Svg>
)

/** 带正文的文件：系统提示词。 */
export const IconFileText = (p: IconProps) => (
  <Svg {...p}>
    <path d="M13.4 3.8H7.6A2.6 2.6 0 0 0 5 6.4v11.2a2.6 2.6 0 0 0 2.6 2.6h8.8a2.6 2.6 0 0 0 2.6-2.6V9.2z" />
    <path d="M13.4 3.8v3.8a1.6 1.6 0 0 0 1.6 1.6H19" />
    <path d="M8.5 13h7M8.5 16.5h5" />
  </Svg>
)

/** 技能：闪电。 */
export const IconBolt = (p: IconProps) => (
  <Svg {...p}>
    <path d="M13 3.5 5.5 13.5H11l-1 7 7.5-10H12z" />
  </Svg>
)

/** 会话摘要：上下两侧向中线收拢。 */
export const IconCompress = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5 9.5h14M5 14.5h14" />
    <path d="m9 3.5 3 3 3-3" />
    <path d="m9 20.5 3-3 3 3" />
  </Svg>
)

/** 模型回复：四角星。 */
export const IconSparkle = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 4.5 13.7 9l4.8 1.7-4.8 1.7L12 17l-1.7-4.6-4.8-1.7L10.3 9z" />
  </Svg>
)
