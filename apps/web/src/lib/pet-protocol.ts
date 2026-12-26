/**
 * 主窗口、桌面宠物窗口与任务框窗口之间的事件名与载荷。各方共用本文件。
 *
 * 必须保持叶子模块：只含常量与类型，类型以 `import type` 引入。宠物窗口导入本文件，
 * 若本文件在运行时导入 store，宠物窗口加载时即创建一份服务连接对象。
 */

import type { PetPack, PetState } from '@qywork/core'
import type { PetEntry, PetResult } from './store/appearance/pet.ts'

/** 推送给宠物窗口与任务框窗口的完整状态。每次整体替换，两个窗口都不保留增量。 */
export interface PetWindowState {
  mood: PetState
  /** 有停靠意图时，即使当前宠物无停靠帧，也由松手位置决定是否解除。 */
  pinned: boolean
  badge: string | null
  bubble: Pick<PetResult, 'conversationId' | 'title' | 'outcome'> | null
  entries: PetEntry[]
  pack: PetPack
  /** 帧文件名 → 图片地址。由主窗口生成：用户宠物包的地址带令牌，宠物窗口不持有令牌。 */
  frames: Record<string, string>
  /** 主窗口实际生效的明暗。宠物窗口的气泡与列表按它取色。 */
  dark: boolean
  /** 个性化的强调色与其上的文字色（角标）。null 表示使用主题的强调色。 */
  accent: { color: string; fg: string } | null
}

/**
 * 任务框与宠物窗口回传的操作。打开会话经外壳命令 `pet_open_main` 先唤起主窗口，不在此列。
 * 关闭宠物只经设置页的开关，两个窗口都不回传关闭操作。
 */
export type PetWindowAction = { type: 'stop'; id: string } | { type: 'drop'; drop: PetDrop | null }

export type PetPoint = { x: number; y: number }
/** 松手时的屏幕位置，及相对主窗口客户区的左上角（物理像素）。主窗口不可见时后者为空。 */
export type PetDrop = PetAnchor & { relative: PetPoint | null; scale: number }
/** 宠物四周容纳角标与动画的留白（逻辑像素）。 */
export const PET_PAD = 14
/** 从输入框拖出时，指针仍由主窗口捕获。移动按客户区物理坐标定位，松手按屏幕逻辑坐标保存。 */
export type PetDrag = { relative: PetPoint; screen: PetPoint; release: boolean }
export const PET_DRAG_EVENT = 'pet://drag'

/** 帧右侧探出边角，手臂接触线距帧顶 94%。留白不属于帧。 */
export function perchOffset(size: number): PetPoint {
  return { x: PET_PAD + size * 0.72, y: PET_PAD + size * 0.94 }
}

/** 宠物在屏幕上的左下角（逻辑像素），即保存与恢复的位置。更换宠物包时窗口尺寸改变，左下角不变。 */
export interface PetAnchor {
  left: number
  bottom: number
  /** 只由手动拖动松手修改。输入框暂时不可见时仍保留。 */
  perched?: true
}

export const PET_WINDOW_LABEL = 'pet'
/**
 * 任务框窗口：气泡与列表。与宠物窗口分开，宠物窗口的尺寸与位置因此不随展开与收起改变。
 * 在同一个窗口中展开时，窗口位置改变的那一帧 WebView 仍按左上角显示上一帧画面，宠物上下跳动一次。
 */
export const PET_BOX_LABEL = 'pet-box'
export const PET_STATE_EVENT = 'pet://state'
export const PET_READY_EVENT = 'pet://ready'
export const PET_ACTION_EVENT = 'pet://action'
/** 宠物窗口在单击宠物后发给任务框窗口，打开或关闭列表，无载荷。 */
export const PET_BOX_TOGGLE_EVENT = 'pet://box-toggle'
/** 外壳在 `pet_open_main` 唤起主窗口后发给主窗口，载荷为会话 id。 */
export const PET_OPEN_EVENT = 'pet://open'
/** 外壳在宠物窗口移动后发给宠物窗口，载荷为窗口左上角的逻辑坐标 `{ x, y }`。 */
export const PET_WINDOW_MOVED_EVENT = 'pet://window-moved'
/** 宠物窗口据窗口位置与尺寸算出宠物的左下角后发给主窗口保存，载荷为 `PetAnchor`。 */
export const PET_MOVED_EVENT = 'pet://moved'
