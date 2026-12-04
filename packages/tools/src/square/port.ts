import { definePort } from '@qywork/agent'
import type { SquareMineItem, SquarePublishSource } from '@qywork/core'

/**
 * 创作广场端口：以本机登录的云端账号发布、列出与下架本人的条目。实现与界面的发布窗口、发布记录调用同一组函数与云端接口
 * （服务端 `square/port.ts`），由装配方注入：只注入已登录云端账号的顶层会话。未注入时 `square` 不注册。
 * 云端拒绝时以云端的说明抛出或返回。
 */
export interface SquarePort {
  /**
   * `cover` 为封面图片：作品与画布的自定义封面（视频作品必填，其余可选），或插件、技能与 MCP 的图标；
   * 宠物与皮肤的封面取自内容，给出时拒绝。校验不通过时返回 `error`。
   */
  publish(input: {
    title: string
    summary: string
    source: SquarePublishSource
    itemId?: string
    cover?: Uint8Array
  }): Promise<
    { ok: true; id: string; version: number; status: string } | { ok: false; error: string }
  >
  /** 本人发布、未下架的条目与其最新版本的审核状态，与发布记录相同。 */
  mine(): Promise<SquareMineItem[]>
  /** 下架本人发布的条目。 */
  remove(id: string): Promise<void>
}

export const SquarePort = definePort<SquarePort>('square')
