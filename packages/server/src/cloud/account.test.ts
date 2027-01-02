/**
 * 覆盖范围：`cloud/account.ts`、`cloud/origin.ts`、`cloud/rename.ts`、`cloud/support.ts`，`api/cloud.ts` 的路由表、错误返回、充值、兑换码、本版说明、公告列表与客服对话，
 * `api/conversations.ts` 的 `/api/models` 中云端型号的显示名称。云端是本文件中的模拟服务，接口与云端仓库的账号、设备与网关接口相同；
 * 配置经 `writeConfig` 写入测试进程的 `QYWORK_HOME`。
 */

import { afterAll, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { readFile, stat, utimes } from 'node:fs/promises'
import { cloudModelSpec, lookupMediaModel, lookupModel, quoteMedia } from '@qywork/ai'
import {
  type Announcement,
  type AnnouncementRead,
  CLOUD_PROTOCOLS_HEADER,
  CLOUD_PROVIDER,
  type CloudModelSpec,
  type CloudRechargeOffer,
  PROVIDER_KINDS,
  rechargePercent,
} from '@qywork/core'
import { catalogKey, configPath, loadConfig, modelSpecOf, type QyConfig } from '@qywork/runtime'
import { createConversation, getConversation, Store, upsertWorkspace } from '@qywork/store'
import { handleCloudApi } from '../api/cloud.ts'
import { writeConfig } from '../api/config.ts'
import { handleConversationsApi, type ModelsResponse } from '../api/conversations.ts'
import type { ApiRequestDeps } from '../api/types.ts'
import type { EventBus } from '../bus.ts'
import { CloudAccount, CloudAccountError } from './account.ts'
import { cloudOrigin } from './origin.ts'
import { renameCloudConversations } from './rename.ts'

const PASSWORD = 'password-123'
const OFFER: CloudRechargeOffer = {
  tiers: [{ minYuan: 50, percent: 7 }],
  serverNow: '2026-11-04T04:00:00.000Z',
  expiresAt: '2026-11-04T04:01:00.000Z',
}

/** 云端公开的公告列表，新者在前。 */
const ANNOUNCEMENTS: Announcement[] = [
  {
    id: '2',
    kind: 'notice',
    version: null,
    title: '服务维护',
    body: '今晚 23:00 维护。',
    publishedAt: '2026-11-05T08:00:00.000Z',
    popupAt: null,
  },
  {
    id: '1',
    kind: 'release',
    version: '0.3.11',
    title: 'qywork 0.3.11 更新',
    body: '- 安装包改从官网下载',
    publishedAt: '2026-11-04T11:22:21.544Z',
    popupAt: null,
  },
]

/** 云端型号的对外编号：随机生成，本机模型库中没有。内部 id 与上游协议只在云端。 */
const SEEDANCE_PUBLIC = 'qy-1a2b3c4d5e6f7a8b'
const CHANNEL_PUBLIC = 'qy-0f1e2d3c4b5a6978'
const OPUS_PUBLIC = 'qy-9a8b7c6d5e4f3a2b'
/** 云端渠道型号在云端的保存规格：渠道、上游协议与渠道目录中的型号名称只在云端。 */
const CHANNEL_SAVED = { channel: 'example', label: '示例渠道视频 480/720p' }
/** 云端为渠道型号下发的规格：按次、按分辨率档位定价，档位参数为 resolution，默认取第一个档位。 */
const CHANNEL_SPEC: CloudModelSpec = {
  operations: ['text_to_video', 'reference_to_video'],
  inputs: { maxImages: 9, maxVideos: 0, maxAudios: 0, transport: 'multipart' },
  params: [
    {
      name: 'duration',
      label: '时长',
      type: 'enum',
      values: [4, 5],
      default: 4,
      description: '可选 4、5 秒',
    },
    {
      name: 'ratio',
      label: '画幅',
      type: 'string',
      shapes: [{ ratio: '16:9', value: '16:9' }],
      default: '16:9',
      description: '支持 16:9',
    },
    {
      name: 'resolution',
      label: '分辨率',
      type: 'enum',
      values: ['480p', '720p'],
      default: '480p',
      description: '可选 480p、720p',
    },
  ],
  meter: { seconds: 'duration', resolution: 'resolution' },
}

const readAt = (id: string): AnnouncementRead => ({
  publishedAt: `2026-11-0${id}T08:00:00.000Z`,
  popupAt: `2026-11-0${id}T09:00:00.000Z`,
})

const cloud = {
  /** `down`：只有 `/v1/me` 以 503 失败，其余接口照常。 */
  me: 'ok' as 'ok' | 'revoked' | 'invalid' | 'down',
  /** 登录时发给本机、此后接受的设备密钥。 */
  key: 'qyd_device_key',
  revoked: 0,
  /** 云端收到的登录与注册请求。 */
  logins: [] as {
    email: string
    password: string
    name: string
    platform: string
    control?: boolean
  }[],
  /** 云端收到的最后一次 `/v1/usage` 查询串、`/v1/requests` 查询串与 `/v1/account` 查询串。 */
  usageQuery: '',
  requestsQuery: '',
  accountQuery: '',
  /** 指定时以这组对话型号替换模拟清单。 */
  chats: null as unknown[] | null,
  /** 型号清单中是否包含后上架的型号。 */
  extraModel: false,
  /** 型号清单中模型库没有的型号是否带规格，以及规格中的对应型号。 */
  nextSpec: true,
  nextBase: 'claude-sonnet-5-5',
  /** 后上架的型号（模型库已收录）是否带规格。 */
  opusSpec: false,
  /** 后台为后上架的型号与渠道型号填写的显示名称。 */
  opusName: '旗舰对话',
  channelName: '视频通道1-480/720p',
  avatar: null as string | null,
  /** 账号的用户名；未设置时为空字符串。 */
  name: '',
  /** 积分余额；兑换成功后增加。 */
  credits: 12.5,
  /** 云端收到的兑换码。 */
  redeemed: [] as string[],
  announcementRead: null as AnnouncementRead | null,
  /** 客服回复中未读的条数。 */
  supportUnread: 0,
  /** 云端收到的客服消息表单。 */
  supportForms: [] as Awaited<ReturnType<Request['formData']>>[],
  /** 云端收到的版本公告查询次数。 */
  notesQueries: 0,
  /** claude-sonnet-5-5 的售价倍率，后台可随时调整。 */
  sonnetRatio: 0.5,
  /** 云端收到的型号清单请求次数。 */
  catalogReads: 0,
  /** 型号清单中是否有生成型号。 */
  media: false,
  /** 型号清单中是否有以对外编号列出、对应 claude-opus-5-5 的对话型号。 */
  publicChat: false,
  /** 型号清单中是否有本机不支持的协议的型号。 */
  futureModel: false,
  /** `/v1/catalog` 与 `/v1/account` 收到的声明支持协议的请求头，按到达顺序。 */
  protocols: [] as (string | null)[],
}

const server: ReturnType<typeof Bun.serve> = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req): Promise<Response> {
    const url = new URL(req.url)
    const path = url.pathname
    const authed = req.headers.get('authorization') === `Bearer ${cloud.key}`
    if (path === '/v1/login' || path === '/v1/register') {
      const body = (await req.json()) as {
        email: string
        password: string
        name: string
        platform: string
        inviteCode?: string
      }
      cloud.logins.push(body)
      if (path === '/v1/register' && body.inviteCode === 'ZZZZZZ') {
        return Response.json(
          { error: { code: 'invite_not_found', message: '邀请码不存在' } },
          { status: 400 },
        )
      }
      if (path === '/v1/login' && body.password !== PASSWORD) {
        return Response.json(
          { error: { code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' } },
          { status: 401 },
        )
      }
      if (path === '/v1/register' && body.email === 'taken@example.com') {
        return Response.json(
          {
            error: {
              code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL',
              message: 'User already exists.',
            },
          },
          { status: 422 },
        )
      }
      return Response.json({ key: cloud.key })
    }
    if (path === '/api/announcements') {
      cloud.notesQueries++
      const version = url.searchParams.get('version')
      if (version === null) return Response.json(ANNOUNCEMENTS)
      if (version === '9.9.9') return Response.json({ error: 'boom' }, { status: 500 })
      return Response.json(
        version === '0.3.11'
          ? {
              id: '1',
              kind: 'release',
              version,
              title: 'qywork 0.3.11 更新',
              body: '- 安装包改从官网下载',
              publishedAt: '2026-11-04T11:22:21.544Z',
            }
          : null,
      )
    }
    if (path === '/v1/device/revoke') {
      cloud.revoked++
      return new Response(null, { status: 204 })
    }
    if (path === '/v1/me' && cloud.me === 'down') return new Response('', { status: 503 })
    if (path.startsWith('/v1/') && cloud.me !== 'ok' && cloud.me !== 'down') {
      const code = cloud.me === 'revoked' ? 'device_revoked' : 'invalid_key'
      return Response.json({ error: { code, message: code } }, { status: 401 })
    }
    if (path === '/v1/me') {
      return Response.json({
        accountId: cloud.key === 'qyd_other_key' ? 'account-b' : 'account-a',
        email: 'me@example.com',
        name: cloud.name,
        credits: cloud.credits,
        avatar: cloud.avatar,
        recharge: true,
        announcementRead: cloud.announcementRead,
        support: true,
        supportUnread: cloud.supportUnread,
      })
    }
    if (path === '/v1/support' && req.method === 'GET' && authed) {
      return Response.json([
        {
          id: '1',
          fromAdmin: true,
          body: '请提供截图',
          attachments: [],
          createdAt: '2026-11-24T01:00:00.000Z',
        },
      ])
    }
    if (path === '/v1/support' && req.method === 'POST' && authed) {
      const form = await req.formData()
      cloud.supportForms.push(form)
      if (form.get('body') === '' && form.getAll('files').length === 0) {
        return Response.json(
          { type: 'error', error: { code: 'invalid_request', message: '消息不能为空' } },
          { status: 400 },
        )
      }
      const files = form.getAll('files').filter((f) => typeof f !== 'string')
      return Response.json(
        {
          id: '2',
          fromAdmin: false,
          body: form.get('body'),
          attachments: files.map((f, i) => ({
            id: String(10 + i),
            name: f.name,
            mime: f.type,
            size: f.size,
          })),
          createdAt: '2026-11-24T02:00:00.000Z',
        },
        { status: 201 },
      )
    }
    if (path === '/v1/support/read' && req.method === 'PUT' && authed) {
      cloud.supportUnread = 0
      return new Response(null, { status: 204 })
    }
    if (path === '/v1/support/files/10' && authed) {
      return new Response('png', {
        headers: {
          'content-type': 'image/png',
          'content-disposition': 'inline',
          'x-content-type-options': 'nosniff',
          'set-cookie': 'a=b',
        },
      })
    }
    if (path === '/v1/recharge' && req.method === 'GET' && authed) return Response.json(OFFER)
    if (path === '/v1/recharge' && req.method === 'POST' && authed) {
      const { amount, expectedBonusCredits } = (await req.json()) as {
        amount: number
        expectedBonusCredits?: number
      }
      if (!Number.isInteger(amount) || amount < 1) {
        return Response.json(
          { error: { code: 'invalid_request', message: '充值金额须为 1–10000 的整数（元）' } },
          { status: 400 },
        )
      }
      const bonusCredits =
        expectedBonusCredits === undefined
          ? 0
          : (amount * rechargePercent(amount, OFFER.tiers)) / 100
      if (expectedBonusCredits !== undefined && expectedBonusCredits !== bonusCredits)
        return new Response(null, { status: 409 })
      return Response.json({
        orderNo: 'QY20261104120000abcdef0123456789',
        codeUrl: 'weixin://wxpay/bizpayurl?pr=TEST',
        amount,
        bonusCredits,
        totalCredits: amount + bonusCredits,
        expiresAt: '2026-11-04T04:05:00.000Z',
      })
    }
    if (path === '/v1/redeem' && req.method === 'POST' && authed) {
      const { code } = (await req.json()) as { code: string }
      cloud.redeemed.push(code)
      const refuse = (status: number, type: string, message: string) =>
        Response.json({ type: 'error', error: { type, code: type, message } }, { status })
      if (code === 'USED2026') return refuse(409, 'redeem_exhausted', '兑换码已兑换完')
      if (code !== 'NEW2026') return refuse(404, 'redeem_not_found', '兑换码不存在')
      cloud.credits += 10
      return Response.json({ credits: 10 })
    }
    if (path === '/v1/recharge/QY20261104120000abcdef0123456789' && authed) {
      return Response.json({ status: 'paid' })
    }
    if (path === '/v1/me/announcement-seen' && req.method === 'PUT' && authed) {
      const { id, popupAt } = (await req.json()) as { id: string; popupAt: string | null }
      cloud.announcementRead = { ...readAt(id), popupAt }
      return new Response(null, { status: 204 })
    }
    if (path === '/v1/me/name' && req.method === 'PUT' && authed) {
      const { name } = (await req.json()) as { name: string }
      if ([...name.trim()].length > 30) {
        return Response.json(
          { error: { code: 'invalid_request', message: '用户名不超过 30 个字符' } },
          { status: 400 },
        )
      }
      cloud.name = name.trim()
      return new Response(null, { status: 204 })
    }
    if (path === '/v1/me/avatar' && req.method === 'PUT' && authed) {
      const { image } = (await req.json()) as { image: string }
      if (!image.startsWith('data:image/')) {
        return Response.json(
          { error: { code: 'invalid_request', message: '头像须为 PNG、JPEG 或 WebP 图片' } },
          { status: 400 },
        )
      }
      cloud.avatar = image
      return new Response(null, { status: 204 })
    }
    if (path === '/v1/usage' && authed) {
      cloud.usageQuery = url.search
      return Response.json({ requests: 3, credits: 1.5, days: [] })
    }
    // 与云端相同：账号概览的各项与分别读取各接口的结果相同。
    if (path === '/v1/account' && authed) {
      cloud.accountQuery = url.search
      cloud.protocols.push(req.headers.get(CLOUD_PROTOCOLS_HEADER))
      const read = async (p: string) =>
        (await server.fetch(new Request(`${url.origin}${p}`, { headers: req.headers }))).json()
      const tz = encodeURIComponent(url.searchParams.get('tz') ?? '')
      return Response.json({
        me: await read('/v1/me'),
        rechargeOffer: await read('/v1/recharge'),
        usage: await read(`/v1/usage?tz=${tz}`),
        catalog: await read('/v1/catalog'),
        requests: await read(`/v1/requests?limit=${url.searchParams.get('limit')}`),
      })
    }
    if (path === '/v1/requests' && authed) {
      cloud.requestsQuery = url.search
      return Response.json([
        { id: 'r1', credits: 0.5, status: 200, errorCode: null, estimated: true },
        { id: 'r2', credits: 0, status: 429, errorCode: 'upstream_429', estimated: false },
        { id: 'r3', credits: 0.1, status: 200, errorCode: 'stream_interrupted' },
        { id: 'r4', credits: 0, status: 0, errorCode: 'service_interrupted' },
        { id: 'r5', credits: 0, status: 0, errorCode: 'media_failed' },
        { id: 'r6', credits: 0, status: 0, errorCode: 'media_cancelled' },
        { id: 'r7', credits: 0, status: 0, errorCode: 'media_unknown_stuck' },
        { id: 'r8', credits: 0, status: 402, errorCode: 'insufficient_credits' },
        { id: 'r9', credits: 0.02, status: 200, errorCode: 'client_disconnected' },
        // 云端未返回 `failure` 时按状态码与错误码得出说明。原始失败形状：流内报错显示为「200 请求被拒绝」。
        { id: 'r10', credits: 0, status: 200, errorCode: 'upstream_stream_error' },
        { id: 'r11', credits: 0.1, status: 504, errorCode: 'stream_interrupted' },
        // 云端返回的说明原样显示，包括 null。
        {
          id: 'r12',
          credits: 0,
          status: 502,
          errorCode: 'upstream_502',
          failure: '上游服务暂时不可用',
        },
        { id: 'r13', credits: 0.5, status: 200, errorCode: null, failure: null },
      ])
    }
    if (path === '/v1/catalog' && authed) {
      cloud.catalogReads++
      cloud.protocols.push(req.headers.get(CLOUD_PROTOCOLS_HEADER))
      const price = { input: 300, output: 1500, cacheRead: 30, cacheWrite: 375 }
      const flat = { ratio: 1, official: false, price }
      return Response.json({
        models: cloud.chats ?? [
          {
            id: 'claude-sonnet-5-5',
            displayName: 'Claude Sonnet 5.5',
            protocol: 'anthropic_messages',
            ratio: cloud.sonnetRatio,
            official: true,
            price,
            spec: { displayName: 'Claude Sonnet 5.5', base: 'claude-sonnet-5-5' },
          },
          {
            id: 'gpt-5',
            displayName: 'GPT-5',
            protocol: 'openai_responses',
            ...flat,
            spec: { displayName: 'GPT-5' },
          },
          {
            id: 'claude-next',
            displayName: 'Claude Next',
            protocol: 'anthropic_messages',
            ...flat,
            spec: cloud.nextSpec
              ? {
                  displayName: 'Claude Next',
                  base: cloud.nextBase,
                  contextWindow: 2_000_000,
                  maxOutputTokens: 128_000,
                }
              : { displayName: 'Claude Next' },
          },
          ...(cloud.extraModel
            ? [
                {
                  id: 'claude-opus-5-5',
                  displayName: cloud.opusName,
                  protocol: 'anthropic_messages',
                  price,
                  spec: {
                    displayName: cloud.opusName,
                    base: cloud.opusSpec ? 'claude-sonnet-5-5' : 'claude-opus-5-5',
                  },
                },
              ]
            : []),
          ...(cloud.futureModel
            ? [
                {
                  id: 'qy-future',
                  displayName: '新协议型号',
                  protocol: 'future_protocol',
                  ...flat,
                  spec: { displayName: '新协议型号' },
                },
              ]
            : []),
          ...(cloud.publicChat
            ? [
                {
                  id: OPUS_PUBLIC,
                  displayName: '旗舰对话',
                  protocol: 'anthropic_messages',
                  ratio: 0.6,
                  official: true,
                  price,
                  spec: { displayName: '旗舰对话', base: 'claude-opus-5-5' },
                },
              ]
            : []),
        ],
        // 与云端相同：`cloudSpec` 由云端按内部 id、上游协议与规格查表得到；`protocol` 与 `spec` 只供已安装的旧版本读取。
        media: cloud.media
          ? [
              {
                id: SEEDANCE_PUBLIC,
                displayName: 'Seedance 2.0',
                output: 'video',
                cloudSpec: cloudModelSpec('doubao-seedance-2-0-260128', 'ark_videos'),
                protocol: 'ark_videos',
                spec: { base: 'doubao-seedance-2-0-260128' },
                unit: 'second',
                unitPrice: { '480p': 0.1, '720p': 0.2, '1080p': 0.4, '4k': 0.8 },
              },
              {
                id: CHANNEL_PUBLIC,
                displayName: cloud.channelName,
                output: 'video',
                cloudSpec: CHANNEL_SPEC,
                protocol: 'example_videos',
                spec: CHANNEL_SAVED,
                unit: 'request',
                unitPrice: { '480p': 1, '720p': 2 },
              },
            ]
          : [],
      })
    }
    return new Response('not found', { status: 404 })
  },
})
const origin: string = `http://127.0.0.1:${server.port}`

afterAll(async () => {
  await server.stop(true)
})

let live: QyConfig
let account: CloudAccount

beforeEach(async () => {
  Object.assign(cloud, {
    me: 'ok',
    key: 'qyd_device_key',
    revoked: 0,
    logins: [],
    usageQuery: '',
    requestsQuery: '',
    accountQuery: '',
    chats: null,
    extraModel: false,
    nextSpec: true,
    nextBase: 'claude-sonnet-5-5',
    opusSpec: false,
    opusName: '旗舰对话',
    channelName: '视频通道1-480/720p',
    avatar: null,
    name: '',
    credits: 12.5,
    redeemed: [],
    announcementRead: null,
    supportUnread: 0,
    supportForms: [],
    notesQueries: 0,
    sonnetRatio: 0.5,
    catalogReads: 0,
    media: false,
    publicChat: false,
    futureModel: false,
    protocols: [],
  })
  live = await loadConfig()
  delete live.catalog
  delete live.providers[CLOUD_PROVIDER]
  delete live.active
  account = new CloudAccount(live, origin)
})

test('登录后写入云端接口：设备密钥只在该接口中，型号带各自的协议；未选模型时不设置默认模型', async () => {
  const state = await account.login('me@example.com', PASSWORD)
  expect(state).toEqual({
    state: 'signed_in',
    accountId: 'account-a',
    email: 'me@example.com',
    name: '',
    credits: 12.5,
    avatar: null,
    provider: CLOUD_PROVIDER,
    origin,
    recharge: true,
    rechargeOffers: true,
    announcementRead: null,
    support: true,
    supportUnread: 0,
  })
  const provider = live.providers[CLOUD_PROVIDER]!
  expect(provider).toMatchObject({ baseUrl: origin, apiKey: 'qyd_device_key' })
  expect(provider.models['claude-sonnet-5-5']?.kind).toBeUndefined()
  expect(provider.models['gpt-5']?.kind).toBe('openai_responses')
  // 网关清单的单价单位是积分：价格记为积分，与账号余额同一单位。
  expect(provider.models['gpt-5']?.price).toEqual({
    input: 300,
    output: 1500,
    cacheRead: 30,
    cacheWrite: 375,
    currency: 'CREDIT',
  })
  expect(live.active).toBeUndefined()
  expect((await loadConfig()).active).toBeUndefined()
  // 一次请求完成登录与登记本设备，只发往接口主机，带本机名称与平台。
  expect(cloud.logins).toEqual([
    {
      email: 'me@example.com',
      password: PASSWORD,
      name: expect.any(String),
      platform: process.platform,
      control: true,
    },
  ])
  // 写入的是磁盘上的配置，而不只是内存中的对象。
  expect((await loadConfig()).providers[CLOUD_PROVIDER]?.apiKey).toBe('qyd_device_key')
})

test('密码错误时给出原因，不写入接口，状态仍为未登录', async () => {
  const failed = account.login('me@example.com', 'wrong-password')
  await expect(failed).rejects.toThrow(new CloudAccountError('邮箱或密码错误'))
  expect(live.providers[CLOUD_PROVIDER]).toBeUndefined()
  expect(await account.state()).toEqual({ state: 'signed_out' })
})

test('已有名为 qywork 但地址不同的接口时：不请求云端（不登记设备），不覆盖该接口，提示中写明其地址', async () => {
  live.providers[CLOUD_PROVIDER] = {
    kind: 'anthropic_messages',
    baseUrl: 'http://localhost:8080',
    apiKey: 'old-key',
    models: {},
  }
  await expect(account.login('me@example.com', PASSWORD)).rejects.toThrow(
    new CloudAccountError(
      '已有名为「qywork」的接口（http://localhost:8080），请先在模型设置中改名或删除',
    ),
  )
  expect(cloud.logins).toEqual([])
  expect(live.providers[CLOUD_PROVIDER]).toMatchObject({
    baseUrl: 'http://localhost:8080',
    apiKey: 'old-key',
  })
  expect(await account.state()).toEqual({ state: 'signed_out' })
})

test('注册：邮箱已注册时给出原因；邀请码随注册请求发送，不存在时给出原因；新邮箱注册后直接登录', async () => {
  await expect(account.register('taken@example.com', PASSWORD)).rejects.toThrow('该邮箱已注册')
  await expect(account.register('new@example.com', PASSWORD, 'ZZZZZZ')).rejects.toThrow(
    '邀请码不存在',
  )
  expect(cloud.logins.at(-1)).toMatchObject({ inviteCode: 'ZZZZZZ' })
  expect((await account.register('new@example.com', PASSWORD)).state).toBe('signed_in')
  expect(live.providers[CLOUD_PROVIDER]?.apiKey).toBe('qyd_device_key')
})

test('账号服务无法连接时给出原因', async () => {
  const offline = new CloudAccount(live, 'http://127.0.0.1:9')
  await expect(offline.login('me@example.com', PASSWORD)).rejects.toThrow('无法连接账号服务')
})

test('账号服务接受连接但不响应时，读取在超时后失败并给出原因；状态仍为已登录、余额未知', async () => {
  const stalled = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Promise<Response>(() => {}),
  })
  try {
    const origin = `http://127.0.0.1:${stalled.port}`
    live.providers[CLOUD_PROVIDER] = {
      kind: 'anthropic_messages',
      baseUrl: origin,
      apiKey: 'qyd_device_key',
      models: {},
    }
    const slow = new CloudAccount(live, origin, { timeoutMs: 50 })
    await expect(slow.overview(50)).rejects.toThrow('无法连接账号服务：请求超时')
    expect(await slow.state()).toMatchObject({ state: 'signed_in', credits: null })
  } finally {
    await stalled.stop(true)
  }
})

test('读取请求因网络连接中断而重发：前两次连接失败，第三次取得结果；三次都失败时给出原因', async () => {
  let connections = 0
  let failing = 2
  const body = JSON.stringify([])
  const flaky = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        connections++
        if (connections <= failing) socket.end()
      },
      data(socket) {
        socket.end(
          `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
        )
      },
    },
  })
  try {
    const origin = `http://127.0.0.1:${flaky.port}`
    const reader = new CloudAccount(live, origin, { resendDelaysMs: [0, 0] })
    expect(await reader.announcements()).toEqual([])
    expect(connections).toBe(3)

    connections = 0
    failing = 3
    // 原因按类别给出，不带运行时的英文原文。
    await expect(reader.announcements()).rejects.toThrow(/^无法连接账号服务：网络连接中断$/)
    expect(connections).toBe(3)
  } finally {
    await flaky.stop(true)
  }
})

test('网关返回 device_revoked 时删除本地接口并清除当前模型；其他 401 不删除', async () => {
  await account.login('me@example.com', PASSWORD)
  live.active = { provider: CLOUD_PROVIDER, model: 'claude-sonnet-5-5' }
  cloud.me = 'invalid'
  expect((await account.state()).state).toBe('signed_in')
  expect(live.providers[CLOUD_PROVIDER]).toBeDefined()
  cloud.me = 'revoked'
  expect(await account.state()).toEqual({ state: 'signed_out', reason: 'revoked' })
  expect(live.providers[CLOUD_PROVIDER]).toBeUndefined()
  expect(live.active?.provider).not.toBe(CLOUD_PROVIDER)
})

test('退出时请求云端吊销本设备并删除本地接口；模型库中由云端写入的条目一并删除，其余字段保留', async () => {
  await account.login('me@example.com', PASSWORD)
  const key = 'claude-next|anthropic_messages'
  expect(live.catalog?.[key]?.cloud).toBe(true)
  await setCatalog(key, { ...live.catalog?.[key], thinksByDefault: true })
  await account.logout()
  expect(cloud.revoked).toBe(1)
  expect(live.providers[CLOUD_PROVIDER]).toBeUndefined()
  expect((await loadConfig()).providers[CLOUD_PROVIDER]).toBeUndefined()
  // 原始失败形状：退出后模型库仍按云端型号的对外编号列出该条目。
  expect(live.catalog?.[key]).toEqual({ thinksByDefault: true })
  expect((await loadConfig()).catalog?.[key]).toEqual({ thinksByDefault: true })
  expect((await account.state()).state).toBe('signed_out')
  // 覆盖层在磁盘上，`beforeEach` 只清除内存中的一份：删除本用例写入的条目，后续用例从空覆盖层开始。
  await writeConfig(live, ({ catalog: _catalog, ...rest }) => rest)
})

test('账号概览以设备密钥一次读取账号、用量、型号与第一页记录：带本机时区与页长；续页带页长与续页位置；失败转为文字', async () => {
  await account.login('me@example.com', PASSWORD)
  const reads = cloud.catalogReads
  const overview = await account.overview(50)
  expect(overview.state).toMatchObject({
    state: 'signed_in',
    accountId: 'account-a',
    email: 'me@example.com',
    credits: 12.5,
  })
  expect(overview.rechargeOffer).toEqual(OFFER)
  expect(overview.usage).toMatchObject({ requests: 3, credits: 1.5 })
  expect(overview.models.map((m) => m.id)).toEqual(['claude-sonnet-5-5', 'gpt-5', 'claude-next'])
  expect(overview.requests.map((r) => r.failure).slice(0, 2)).toEqual([null, '429 请求过多'])
  // 本机只发出一次请求（模拟云端在内部分别读取各项）。
  expect(cloud.catalogReads).toBe(reads + 1)
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  expect(Object.fromEntries(new URLSearchParams(cloud.accountQuery))).toEqual({ tz, limit: '50' })
  expect(await account.requests('2026-11-01T00:00:00.000Z', 50)).toEqual([
    { id: 'r1', credits: 0.5, failure: null, estimated: true },
    { id: 'r2', credits: 0, failure: '429 请求过多', estimated: false },
    { id: 'r3', credits: 0.1, failure: '输出中断' },
    { id: 'r4', credits: 0, failure: '云端服务中断' },
    { id: 'r5', credits: 0, failure: '生成失败' },
    { id: 'r6', credits: 0, failure: '已撤销' },
    { id: 'r7', credits: 0, failure: '结果不明' },
    { id: 'r8', credits: 0, failure: '积分不足' },
    { id: 'r9', credits: 0.02, failure: '客户端断开' },
    { id: 'r10', credits: 0, failure: '上游中途报错' },
    { id: 'r11', credits: 0.1, failure: '上游响应超时' },
    { id: 'r12', credits: 0, failure: '上游服务暂时不可用' },
    { id: 'r13', credits: 0.5, failure: null },
  ] as never)
  expect(Object.fromEntries(new URLSearchParams(cloud.requestsQuery))).toEqual({
    limit: '50',
    before: '2026-11-01T00:00:00.000Z',
  })
})

test('账号首页与续页均保留其他设备的估算标记，仅在缺字段时查询本机', async () => {
  await account.login('me@example.com', PASSWORD)
  const keys: string[][] = []
  const deps = {
    cloud: account,
    store: {
      db: {
        query: () => ({
          all: (_provider: string, ids: string) => {
            keys.push(JSON.parse(ids))
            return [{ id: 'r2' }, { id: 'r3' }]
          },
        }),
      },
    },
  } as unknown as ApiRequestDeps
  for (const path of ['account', 'requests?before=2026-11-01']) {
    const url = new URL(`http://x/api/cloud/${path}`)
    const response = await handleCloudApi(url, new Request(url.href), deps)
    const data = (await response!.json()) as
      | { requests: { estimated?: boolean }[] }
      | { estimated?: boolean }[]
    const rows = Array.isArray(data) ? data : data.requests
    expect(rows.slice(0, 4).map((r) => r.estimated)).toEqual([true, false, true, undefined])
  }
  expect(keys).toHaveLength(2)
  for (const ids of keys) {
    expect(ids).not.toContain('r1')
    expect(ids).not.toContain('r2')
    expect(ids).toContain('r3')
  }
})

test('读取账号概览时设备已被移除：删除本地接口，接口以 400 返回原因', async () => {
  await account.login('me@example.com', PASSWORD)
  cloud.me = 'revoked'
  const deps = { cloud: account } as unknown as ApiRequestDeps
  const res = await handleCloudApi(
    new URL('http://x/api/cloud/account'),
    new Request('http://x/api/cloud/account'),
    deps,
  )
  expect(res?.status).toBe(400)
  expect(await res?.json()).toEqual({ error: 'cloud', message: '设备已被移除' })
  expect(live.providers[CLOUD_PROVIDER]).toBeUndefined()
  expect(await account.state()).toEqual({ state: 'signed_out', reason: 'revoked' })
})

test('本版说明：未登录也可读取；没有该版本的公告时为 null；版本号无效时不请求云端；云端出错时给出原因', async () => {
  expect(await account.releaseNotes('0.3.11')).toEqual({
    version: '0.3.11',
    title: 'qywork 0.3.11 更新',
    body: '- 安装包改从官网下载',
    publishedAt: '2026-11-04T11:22:21.544Z',
  })
  expect(await account.releaseNotes('0.3.12')).toBeNull()
  expect(cloud.notesQueries).toBe(2)
  await expect(account.releaseNotes('0.3.12&x=1')).rejects.toThrow('版本号无效')
  expect(cloud.notesQueries).toBe(2)
  await expect(account.releaseNotes('9.9.9')).rejects.toThrow('账号服务返回 500')
  await expect(new CloudAccount(live, 'http://127.0.0.1:9').releaseNotes('0.3.11')).rejects.toThrow(
    '无法连接账号服务',
  )
})

test('本版说明接口：未配置云端时为 null；版本号无效时以 400 返回原因', async () => {
  const get = (cloud: CloudAccount | null, version: string) =>
    handleCloudApi(
      new URL(`http://x/api/cloud/release-notes?version=${encodeURIComponent(version)}`),
      new Request('http://x/api/cloud/release-notes'),
      { cloud } as unknown as ApiRequestDeps,
    )
  const none = await get(null, '0.3.11')
  expect(none?.status).toBe(200)
  expect(await none?.json()).toBeNull()
  expect(await (await get(account, '0.3.11'))?.json()).toMatchObject({ version: '0.3.11' })
  const bad = await get(account, 'latest')
  expect(bad?.status).toBe(400)
  expect(await bad?.json()).toEqual({ error: 'cloud', message: '版本号无效：latest' })
})

test('客服对话：读取、发送（附上本机版本与附件）、记为已读后未读数清零、附件只转交内容相关的响应头；云端拒绝时以 400 返回原因', async () => {
  await account.login('me@example.com', PASSWORD)
  cloud.supportUnread = 1
  expect(await account.state()).toMatchObject({ support: true, supportUnread: 1 })
  const deps = { cloud: account } as unknown as ApiRequestDeps
  const call = (path: string, init?: RequestInit) =>
    handleCloudApi(new URL(`http://x${path}`), new Request(`http://x${path}`, init), deps)

  const thread = await call('/api/cloud/support')
  expect(await thread?.json()).toMatchObject([{ id: '1', fromAdmin: true, body: '请提供截图' }])

  const form = new FormData()
  form.set('body', '无法发送')
  form.append('files', new File(['png'], 'shot.png', { type: 'image/png' }))
  const sent = await call('/api/cloud/support', { method: 'POST', body: form })
  expect(await sent?.json()).toMatchObject({
    id: '2',
    body: '无法发送',
    attachments: [{ name: 'shot.png', mime: 'image/png', size: 3 }],
  })
  expect(cloud.supportForms[0]?.get('appVersion')).toBe(
    JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')).version,
  )

  const read = await call('/api/cloud/support/read', {
    method: 'POST',
    body: JSON.stringify({ id: '1' }),
  })
  expect(await read?.json()).toMatchObject({ state: 'signed_in', supportUnread: 0 })

  const file = await call('/api/cloud/support/files/10')
  expect(file?.headers.get('content-type')).toBe('image/png')
  expect(file?.headers.get('x-content-type-options')).toBe('nosniff')
  expect(file?.headers.get('set-cookie')).toBeNull()
  expect(await file?.text()).toBe('png')

  const empty = new FormData()
  empty.set('body', '')
  const refused = await call('/api/cloud/support', { method: 'POST', body: empty })
  expect(refused?.status).toBe(400)
  expect(await refused?.json()).toEqual({
    error: 'cloud',
    message: '账号服务返回 400：消息不能为空',
  })

  // 云端暂时无法访问：不显示入口，未读数为 0。
  cloud.me = 'down'
  expect(await account.state()).toMatchObject({ support: false, supportUnread: 0 })
})

test('公告列表：未登录也可读取，原样返回云端的顺序；未配置云端时接口返回空数组', async () => {
  expect(await account.announcements()).toEqual(ANNOUNCEMENTS)
  const get = (cloud: CloudAccount | null) =>
    handleCloudApi(
      new URL('http://x/api/cloud/announcements'),
      new Request('http://x/api/cloud/announcements'),
      { cloud } as unknown as ApiRequestDeps,
    )
  expect(await (await get(account))?.json()).toEqual(ANNOUNCEMENTS)
  const none = await get(null)
  expect(none?.status).toBe(200)
  expect(await none?.json()).toEqual([])
})

test('账号概览实时读取云端型号清单，单价为积分 / 百万 token；新上架的型号同时写入配置', async () => {
  await account.login('me@example.com', PASSWORD)
  cloud.extraModel = true
  const { models } = await account.overview(50)
  expect(models.map((m) => m.id)).toEqual([
    'claude-sonnet-5-5',
    'gpt-5',
    'claude-next',
    'claude-opus-5-5',
  ])
  const chat = models.flatMap((m) => (m.output === 'chat' ? [m] : []))
  expect(chat[1]?.price).toMatchObject({ input: 300, output: 1500 })
  expect(chat[0]?.ratio).toBe(0.5)
  expect(chat.map((m) => m.official)).toEqual([true, false, false, false])
  // 云端按官方价计价且本机模型库有单价的型号只写倍率；其余写单价。
  const stored = live.providers[CLOUD_PROVIDER]?.models ?? {}
  expect(stored['claude-sonnet-5-5']?.price).toEqual({ scale: 0.5, currency: 'CREDIT' })
  expect(stored['gpt-5']?.price).toEqual({
    input: 300,
    output: 1500,
    cacheRead: 30,
    cacheWrite: 375,
    currency: 'CREDIT',
  })
  expect(Object.keys(stored)).toContain('claude-opus-5-5')
  expect(Object.keys((await loadConfig()).providers[CLOUD_PROVIDER]?.models ?? {})).toContain(
    'claude-opus-5-5',
  )
})

/** 原始失败形状：后台把倍率从 0.5 改为 0.35 后，电脑端仍按 0.5 记账，直到打开账号窗口。 */
test('同步型号清单：后台调价后配置中的倍率随之更新；清单未变时不重写配置文件；未登录时不请求云端', async () => {
  await account.syncModels()
  await account.catalogChanged()
  expect(cloud.catalogReads).toBe(0)
  await account.login('me@example.com', PASSWORD)
  const price = () => live.providers[CLOUD_PROVIDER]?.models['claude-sonnet-5-5']?.price
  expect(price()).toEqual({ scale: 0.5, currency: 'CREDIT' })
  cloud.sonnetRatio = 0.35
  await account.catalogChanged()
  expect(price()).toEqual({ scale: 0.35, currency: 'CREDIT' })
  expect(
    (await loadConfig()).providers[CLOUD_PROVIDER]?.models['claude-sonnet-5-5']?.price,
  ).toEqual({ scale: 0.35, currency: 'CREDIT' })
  // 把修改时间设为过去的固定时刻：文件若被重写，修改时间变为当前时刻，不依赖时间戳精度与等待时长。
  const past = new Date(Date.now() - 60_000)
  await utimes(configPath(), past, past)
  const before = (await stat(configPath())).mtimeMs
  await account.catalogChanged()
  expect((await stat(configPath())).mtimeMs).toBe(before)
})

test('读取型号清单时声明本机支持的对话协议：登录、同步与账号概览', async () => {
  const declared = PROVIDER_KINDS.join(',')
  await account.login('me@example.com', PASSWORD)
  await account.catalogChanged()
  await account.overview(20)
  // 账号概览的请求头由模拟云端转给内部读取的清单，两处各记一次。
  expect(cloud.protocols).toEqual([declared, declared, declared, declared])
})

/**
 * 原始失败形状：清单中有本机不支持的协议时，配置校验拒绝写入，同步不检查写入结果，没有任何记录，
 * 本机的型号与价格停在上一次，此后每次同步都同样失败。
 */
test('清单中有本机不支持的协议时：写入被拒绝，同步报错并沿用已保存的型号，不记为已同步', async () => {
  const start = Date.now()
  await account.login('me@example.com', PASSWORD)
  const saved = JSON.stringify(live.providers[CLOUD_PROVIDER]?.models)
  cloud.futureModel = true
  try {
    // 登录时的同步已超过一分钟。
    setSystemTime(new Date(start + 2 * 60_000))
    await expect(account.overview(20)).rejects.toThrow('写入配置失败')
    expect(JSON.stringify(live.providers[CLOUD_PROVIDER]?.models)).toBe(saved)
    // 推送触发的同步只记录失败，不抛出。
    await account.catalogChanged()
    expect(JSON.stringify(live.providers[CLOUD_PROVIDER]?.models)).toBe(saved)
    // 失败的同步不记为已同步：30 秒后开始一轮前仍重新读取（记为已同步时清单视为最新，不读取），失败时抛出，调用方沿用已保存的价格。
    const reads = cloud.catalogReads
    setSystemTime(new Date(start + 2 * 60_000 + 30_000))
    await expect(account.syncModels()).rejects.toThrow('写入配置失败')
    expect(cloud.catalogReads).toBe(reads + 1)
  } finally {
    setSystemTime()
  }
})

/** 等待后台同步完成。按 `performance.now()` 计时：用例以 `setSystemTime` 拨动了 `Date.now()`。 */
async function until(cond: () => boolean): Promise<void> {
  const end = performance.now() + 3000
  while (!cond()) {
    if (performance.now() > end) throw new Error('等待超时')
    await Bun.sleep(5)
  }
}

/** 原始失败形状：云端上架新型号后，要打开账号窗口才出现在模型选择中。 */
test('读取账号状态时，型号清单超过一分钟未同步即在后台同步，新上架的型号写入配置', async () => {
  await account.login('me@example.com', PASSWORD)
  cloud.extraModel = true
  const reads = cloud.catalogReads
  await account.state()
  expect(cloud.catalogReads).toBe(reads)
  setSystemTime(new Date(Date.now() + 61_000))
  try {
    await account.state()
    await until(() => 'claude-opus-5-5' in (live.providers[CLOUD_PROVIDER]?.models ?? {}))
  } finally {
    setSystemTime()
  }
})

/**
 * 原始失败形状：每一轮开始前都读取型号清单，经代理新建到云端的连接常需数秒，超过 3 秒即放弃，
 * 一轮要先等待这段时间才开始（日志中「同步云端价格失败」反复出现）。
 */
test('开始一轮前：清单已是最新时不读取；推送通道连上时同步一次，此后改动由推送送达；断开后按一分钟判断', async () => {
  await account.login('me@example.com', PASSWORD)
  const price = () => live.providers[CLOUD_PROVIDER]?.models['claude-sonnet-5-5']?.price
  const reads = cloud.catalogReads
  await account.syncModels()
  expect(cloud.catalogReads).toBe(reads)
  const at = Date.now()
  try {
    cloud.sonnetRatio = 0.35
    setSystemTime(new Date(at + 61_000))
    await account.syncModels()
    expect(cloud.catalogReads).toBe(reads + 1)
    expect(price()).toEqual({ scale: 0.35, currency: 'CREDIT' })

    account.setPushChannel(true)
    await until(() => cloud.catalogReads === reads + 2)
    setSystemTime(new Date(at + 5 * 60_000))
    await account.syncModels()
    expect(cloud.catalogReads).toBe(reads + 2)
    cloud.sonnetRatio = 0.4
    await account.catalogChanged()
    expect(price()).toEqual({ scale: 0.4, currency: 'CREDIT' })

    account.setPushChannel(false)
    setSystemTime(new Date(at + 7 * 60_000))
    await account.syncModels()
    expect(cloud.catalogReads).toBe(reads + 4)
  } finally {
    setSystemTime()
  }
})

/**
 * 原始失败形状：同步时按配置中已有的顺序写入，新上架的型号排在最后，已下架的型号仍在原位，
 * 输入框的模型列表与账号窗口中按清单排列的型号表顺序不同。
 * 没有显示名称的条目是使用对外编号之前按内部 id 写入的，同步时删除，指向它的默认模型一并删除，不改用其他型号。
 */
test('同步型号清单：配置中的型号按清单的顺序排列，已下架的排在最后；用户的档位保留；没有显示名称的旧条目删除', async () => {
  await account.login('me@example.com', PASSWORD)
  await writeConfig(live, (c) => {
    const p = c.providers[CLOUD_PROVIDER]!
    return {
      ...c,
      providers: {
        ...c.providers,
        [CLOUD_PROVIDER]: {
          ...p,
          models: {
            'claude-old': { displayName: 'Claude Old' },
            'relay-internal-id': {},
            'claude-next': p.models['claude-next']!,
            'gpt-5': { ...p.models['gpt-5']!, effort: 'high' },
          },
        },
      },
      active: { provider: CLOUD_PROVIDER, model: 'relay-internal-id' },
    }
  })
  await account.catalogChanged()
  const stored = live.providers[CLOUD_PROVIDER]?.models ?? {}
  expect(Object.keys(stored)).toEqual(['claude-sonnet-5-5', 'gpt-5', 'claude-next', 'claude-old'])
  expect(stored['claude-old']?.delisted).toBe(true)
  expect(stored['gpt-5']?.effort).toBe('high')
  expect(live.active).toBeUndefined()
  expect(JSON.stringify(await loadConfig())).not.toContain('relay-internal-id')
})

/**
 * 原始失败形状：默认对话模型下架后仍是默认值，新会话都建在它上面、首次发送即被拒绝；模型选择不列出已下架的型号，
 * 界面上无处显示这个默认值。
 */
test('同步型号清单：默认对话模型下架时清除默认值，不改用其他型号', async () => {
  await account.login('me@example.com', PASSWORD)
  await writeConfig(live, (c) => {
    const p = c.providers[CLOUD_PROVIDER]!
    return {
      ...c,
      providers: {
        ...c.providers,
        [CLOUD_PROVIDER]: {
          ...p,
          models: { ...p.models, 'claude-old': { displayName: 'Claude Old' } },
        },
      },
      active: { provider: CLOUD_PROVIDER, model: 'claude-old' },
    }
  })
  await account.catalogChanged()
  expect(live.providers[CLOUD_PROVIDER]?.models['claude-old']?.delisted).toBe(true)
  expect(live.active).toBeUndefined()
  expect((await loadConfig()).active).toBeUndefined()
})

/**
 * 原始失败形状（2026-11-26 用户会话诊断）：云端型号改用对外编号之前创建的会话记录内部 id（`deepseek-flash`），
 * 同步删除旧条目之后，下一轮仍以该 id 发送，云端以「模型不可用」拒绝；指向旧 id 的默认对话模型被删除。
 */
test('同步型号清单：记录旧型号 id 的云端会话与默认对话模型改为该型号的对外编号；对应型号相同的型号有多个时不改', async () => {
  cloud.publicChat = true
  const store = new Store({ path: ':memory:' })
  const published: unknown[] = []
  const bus = { publish: (event: unknown) => published.push(event) }
  const syncing = new CloudAccount(live, origin, {
    onModelsRenamed: (renamed) =>
      renameCloudConversations(store, bus as unknown as Pick<EventBus, 'publish'>, renamed),
  })
  await syncing.login('me@example.com', PASSWORD)
  const ws = upsertWorkspace(store, '/ws', 'ws')
  const onCloud = (model: string) =>
    createConversation(store, { workspaceId: ws.id, provider: CLOUD_PROVIDER, model })
  // 同步之前的配置：旧 id 的条目没有显示名称，默认对话模型指向它。
  const staleDefault = () =>
    writeConfig(live, (c) => {
      const p = c.providers[CLOUD_PROVIDER]!
      return {
        ...c,
        providers: {
          ...c.providers,
          [CLOUD_PROVIDER]: { ...p, models: { ...p.models, 'claude-opus-5-5': {} } },
        },
        active: { provider: CLOUD_PROVIDER, model: 'claude-opus-5-5' },
      }
    })

  const stale = onCloud('claude-opus-5-5')
  const own = createConversation(store, {
    workspaceId: ws.id,
    provider: 'main',
    model: 'claude-opus-5-5',
  })
  await staleDefault()
  await syncing.catalogChanged()
  expect(live.active).toEqual({ provider: CLOUD_PROVIDER, model: OPUS_PUBLIC })
  expect(getConversation(store, stale.id)?.model).toBe(OPUS_PUBLIC)
  expect(getConversation(store, own.id)?.model).toBe('claude-opus-5-5')
  expect(published).toEqual([
    expect.objectContaining({
      type: 'conversation.updated',
      conversationId: stale.id,
      model: OPUS_PUBLIC,
    }),
  ])

  // 另一个型号的对应型号也是 claude-opus-5-5：无法确定旧 id 对应哪一个，会话与默认值都不改为其中之一。
  cloud.nextBase = 'claude-opus-5-5'
  const ambiguous = onCloud('claude-opus-5-5')
  await staleDefault()
  await syncing.catalogChanged()
  expect(live.active).toBeUndefined()
  expect(getConversation(store, ambiguous.id)?.model).toBe('claude-opus-5-5')
  expect(published).toHaveLength(1)
})

/** 以配置接口写入一条模型库覆盖，与用户在模型库中修改的写入路径相同。 */
async function setCatalog(key: string, entry: Record<string, unknown>): Promise<void> {
  await writeConfig(live, (c) => ({ ...c, catalog: { ...c.catalog, [key]: entry } }))
}

test('模型库没有的型号：云端规格带来源标记写入覆盖层，不含显示名称；云端修改规格后整体替换，清空后删除，其余字段保留；清单中已没有的型号删除', async () => {
  await account.login('me@example.com', PASSWORD)
  const key = 'claude-next|anthropic_messages'
  expect(live.catalog?.[key]).toEqual({
    base: 'claude-sonnet-5-5',
    contextWindow: 2_000_000,
    maxOutputTokens: 128_000,
    cloud: true,
  })
  // 模型库已有的型号不写入覆盖层。
  expect(live.catalog?.['claude-sonnet-5-5|anthropic_messages']).toBeUndefined()
  expect((await loadConfig()).catalog?.[key]?.contextWindow).toBe(2_000_000)

  // 带来源标记的条目中的显示名称归同步所有：同步时删除。
  await setCatalog(key, {
    ...live.catalog?.[key],
    displayName: 'Claude Next',
    thinksByDefault: true,
  })
  // 对应型号不在本机模型库中：不写该项，也不保留此前写入的对应型号。
  cloud.nextBase = 'model-unknown-here'
  await account.overview(50)
  expect(live.catalog?.[key]).toEqual({
    contextWindow: 2_000_000,
    maxOutputTokens: 128_000,
    thinksByDefault: true,
    cloud: true,
  })
  cloud.nextSpec = false
  await account.overview(50)
  expect(live.catalog?.[key]).toEqual({ thinksByDefault: true })

  // 清单中已没有的型号（使用对外编号之前按内部 id 写入的条目）：删除归同步所有的四项。
  const gone = 'relay-internal-id|anthropic_messages'
  await setCatalog(gone, { base: 'claude-sonnet-5-5', contextWindow: 9, cloud: true })
  await account.overview(50)
  expect(live.catalog?.[gone]).toBeUndefined()
})

test('本机模型库已收录的型号：带来源标记的条目删除归同步所有的四项，不论是否仍在清单中；不带标记的条目不变', async () => {
  await account.login('me@example.com', PASSWORD)
  const opus = 'claude-opus-5-5|anthropic_messages'
  const haiku = 'claude-haiku-5-5|anthropic_messages'
  const sonnet = 'claude-sonnet-5-5|anthropic_messages'
  await setCatalog(opus, {
    displayName: 'Opus',
    base: 'claude-sonnet-5-5',
    contextWindow: 1,
    thinksByDefault: true,
    cloud: true,
  })
  await setCatalog(haiku, { contextWindow: 5, cloud: true })
  await setCatalog(sonnet, { base: 'claude-haiku-5-5' })
  cloud.extraModel = true
  cloud.opusSpec = true
  await account.overview(50)
  expect(live.catalog?.[opus]).toEqual({ thinksByDefault: true })
  expect(live.catalog?.[haiku]).toBeUndefined()
  expect(live.catalog?.[sonnet]).toEqual({ base: 'claude-haiku-5-5' })
  expect((await loadConfig()).catalog?.[haiku]).toBeUndefined()
})

/** 以当前配置读取 `/api/models`。 */
async function listModels(): Promise<ModelsResponse> {
  const res = await handleConversationsApi(
    new URL('http://x/api/models'),
    new Request('http://x/api/models'),
    { config: live } as unknown as ApiRequestDeps,
  )
  return (await res!.json()) as ModelsResponse
}

test('同型号的分组、售价与顺序来自清单；改名和停用不替换编号或推理档位', async () => {
  const shortName = '对话 · X'
  const fast = {
    id: OPUS_PUBLIC,
    protocol: 'anthropic_messages',
    spec: { base: 'claude-opus-5-5' },
    shortName,
    group: { id: 'z', name: '性能分组' },
    displayName: '对话 · X · 性能分组',
    official: true,
    ratio: 0.8,
    price: { input: 20, output: 80, cacheRead: 2, cacheWrite: 25 },
  }
  const saver = {
    ...fast,
    id: 'qy-1234567890abcdef',
    group: { id: 'a', name: '特惠分组' },
    displayName: '对话 · X · 特惠分组',
    official: false,
    ratio: 2,
    price: { input: 0.0175, output: 4, cacheRead: 0, cacheWrite: 0 },
  }
  cloud.chats = [fast, saver]
  await account.login('me@example.com', PASSWORD)
  const rows = async () =>
    (await listModels()).providers.find((p) => p.name === CLOUD_PROVIDER)!.models
  expect(await rows()).toMatchObject([
    { id: fast.id, group: fast.group, shortName, label: fast.displayName, price: { scale: 0.8 } },
    {
      id: saver.id,
      group: saver.group,
      shortName,
      label: saver.displayName,
      price: { input: 0.0175, output: 4 },
    },
  ])
  const active = { provider: CLOUD_PROVIDER, model: saver.id }
  await writeConfig(live, (c) => {
    const p = c.providers[CLOUD_PROVIDER]!
    const models = {
      [fast.id]: { ...p.models[fast.id], effort: 'high' as const },
      [saver.id]: { ...p.models[saver.id], effort: 'low' as const },
    }
    return { ...c, active, providers: { ...c.providers, [CLOUD_PROVIDER]: { ...p, models } } }
  })
  saver.group.name = '特惠分组二'
  saver.displayName = '对话 · X · 特惠分组二'
  cloud.chats = [saver, fast]
  expect((await account.overview(20)).models).toMatchObject([
    {
      id: saver.id,
      group: saver.group,
      shortName,
      displayName: saver.displayName,
      price: saver.price,
    },
    { id: fast.id, group: fast.group, shortName, displayName: fast.displayName, ratio: 0.8 },
  ])
  live = await loadConfig()
  account = new CloudAccount(live, origin)
  expect(live.active).toEqual(active)
  expect(await rows()).toMatchObject([
    { id: saver.id, group: saver.group, label: saver.displayName, effort: 'low' },
    { id: fast.id, group: fast.group, label: fast.displayName, effort: 'high' },
  ])
  cloud.chats = [fast]
  await account.catalogChanged()
  expect(live.active).toBeUndefined()
  expect((await rows())[1]).toMatchObject({
    id: saver.id,
    label: saver.displayName,
    delisted: true,
  })
  cloud.chats = []
  await account.catalogChanged()
  expect((await rows()).map((m) => [m.label, m.delisted])).toEqual([
    [fast.displayName, true],
    [saver.displayName, true],
  ])
  cloud.chats = [{ ...saver, spec: {}, official: true, ratio: 0.45 }]
  await account.catalogChanged()
  expect((await rows())[0]?.price).toEqual({ scale: 0.45 })
  expect(live.providers[CLOUD_PROVIDER]!.models[saver.id]).toMatchObject({
    effort: 'low',
    price: { ...saver.price, currency: 'CREDIT' },
  })
})

/**
 * 原始失败形状：后台为型号填写的显示名称不显示。模型库已收录的型号（`claude-opus-5-5`）显示模型库的名称，
 * 渠道型号显示渠道目录的名称；名称写入模型库覆盖层时，用户自建接口中的同名型号也显示云端的名称。
 */
test('后台填写的显示名称：写入云端接口下的型号条目，模型列表按它显示；不写入覆盖层，自建接口的同名型号不变；改名后随同步替换', async () => {
  cloud.extraModel = true
  cloud.media = true
  await account.login('me@example.com', PASSWORD)
  await writeConfig(live, (c) => ({
    ...c,
    providers: {
      ...c.providers,
      mine: {
        kind: 'anthropic_messages',
        apiKey: 'sk-mine',
        models: { 'claude-opus-5-5': {} },
      },
    },
  }))
  const chatLabel = (body: ModelsResponse, provider: string, id: string) =>
    body.providers.find((p) => p.name === provider)?.models.find((m) => m.id === id)?.label
  const mediaLabel = (body: ModelsResponse, id: string) =>
    body.media.find((m) => m.provider === CLOUD_PROVIDER && m.id === id)?.label

  let body = await listModels()
  expect(chatLabel(body, CLOUD_PROVIDER, 'claude-opus-5-5')).toBe('旗舰对话')
  expect(chatLabel(body, CLOUD_PROVIDER, 'claude-next')).toBe('Claude Next')
  expect(chatLabel(body, 'mine', 'claude-opus-5-5')).toBe('Claude Opus 5.5')
  expect(mediaLabel(body, CHANNEL_PUBLIC)).toBe('视频通道1-480/720p')
  expect(mediaLabel(body, SEEDANCE_PUBLIC)).toBe('Seedance 2.0')
  expect(live.catalog?.['claude-opus-5-5|anthropic_messages']?.displayName).toBeUndefined()
  expect(live.catalog?.['claude-next|anthropic_messages']?.displayName).toBeUndefined()

  // 后台改名：同步后名称替换，用户为该型号选定的档位保留。
  await writeConfig(live, (c) => {
    const p = c.providers[CLOUD_PROVIDER]!
    const opus = { ...p.models['claude-opus-5-5']!, effort: 'high' as const }
    return {
      ...c,
      providers: {
        ...c.providers,
        [CLOUD_PROVIDER]: { ...p, models: { ...p.models, 'claude-opus-5-5': opus } },
      },
    }
  })
  cloud.opusName = '旗舰对话二代'
  cloud.channelName = '视频通道2'
  await account.catalogChanged()
  expect(live.providers[CLOUD_PROVIDER]?.models['claude-opus-5-5']).toMatchObject({
    displayName: '旗舰对话二代',
    effort: 'high',
  })
  body = await listModels()
  expect(chatLabel(body, CLOUD_PROVIDER, 'claude-opus-5-5')).toBe('旗舰对话二代')
  expect(mediaLabel(body, CHANNEL_PUBLIC)).toBe('视频通道2')
  expect((await loadConfig()).providers[CLOUD_PROVIDER]?.media?.[CHANNEL_PUBLIC]?.displayName).toBe(
    '视频通道2',
  )
})

test('公告已读位置：以设备密钥写入云端账号，状态中带该位置', async () => {
  expect(await account.login('me@example.com', PASSWORD)).toMatchObject({ announcementRead: null })
  expect(await account.markAnnouncementSeen('7', readAt('7'))).toMatchObject({
    state: 'signed_in',
    announcementRead: readAt('7'),
  })
  expect(cloud.announcementRead).toEqual(readAt('7'))
})

/**
 * 原始失败形状：`/v1/me` 读取失败时账号状态的已读位置为 null，与「未读过任何公告」相同，界面把最新一条判为未读，
 * 窗口每次获得焦点时读取失败一次，圆点即重新出现。
 */
test('公告已读位置：云端读取失败时沿用上一次取得的值；写入后读取失败仍为写入的值；从未取得或密钥已换时缺省', async () => {
  cloud.announcementRead = readAt('7')
  expect(await account.login('me@example.com', PASSWORD)).toMatchObject({
    announcementRead: readAt('7'),
  })
  expect(account.skillAccount()).toBe('account-a')
  cloud.me = 'down'
  expect(await account.state()).toMatchObject({ credits: null, announcementRead: readAt('7') })
  cloud.me = 'ok'
  cloud.announcementRead = readAt('8')
  expect(await account.state()).toMatchObject({ credits: 12.5, announcementRead: readAt('8') })
  cloud.me = 'down'
  expect(await account.state()).toMatchObject({ credits: null, announcementRead: readAt('8') })

  expect(await account.markAnnouncementSeen('9', readAt('9'))).toMatchObject({
    credits: null,
    announcementRead: readAt('9'),
  })
  expect(cloud.announcementRead).toEqual(readAt('9'))

  // 本次运行中从未取得：缺省，不是 null。
  const fresh = new CloudAccount(live, origin)
  const unknown = await fresh.state()
  expect(unknown).toMatchObject({ state: 'signed_in', credits: null })
  expect(unknown).not.toHaveProperty('announcementRead')

  // 退出后以另一个账号登录（云端发给新的设备密钥），读取失败时不沿用上一个账号的值。
  await account.logout()
  expect(await account.state()).toEqual({ state: 'signed_out' })
  cloud.key = 'qyd_other_key'
  const other = await account.login('other@example.com', PASSWORD)
  expect(other).toMatchObject({ state: 'signed_in', credits: null })
  expect(other).not.toHaveProperty('announcementRead')
  expect(account.skillAccount()).toBeNull()
})

test('浏览器的本机资料只取已核实的账号，退出调用不等网络即撤回，未核实的新账号不沿用', async () => {
  const identities: (string | null)[] = []
  const client = new CloudAccount(live, origin, { onIdentity: (value) => identities.push(value) })
  await client.login('me@example.com', PASSWORD)
  expect(identities.at(-1)).toBe('account-a')
  const signOut = client.logout()
  expect(identities.at(-1)).toBeNull()
  await signOut
  cloud.me = 'down'
  cloud.key = 'qyd_other_key'
  const offline = await client.login('other@example.com', PASSWORD)
  expect(offline).not.toHaveProperty('accountId')
  expect(identities.at(-1)).toBeNull()
  cloud.me = 'ok'
  expect(await client.state()).toMatchObject({ accountId: 'account-b', email: 'me@example.com' })
  expect(identities.at(-1)).toBe('account-b')
  expect(client.skillAccount()).toBe('account-b')
})

test('更换头像：以设备密钥写入云端，状态中带头像；格式不正确时给出云端的原因', async () => {
  await account.login('me@example.com', PASSWORD)
  const image = 'data:image/webp;base64,UklGRg=='
  expect(await account.setAvatar(image)).toMatchObject({ state: 'signed_in', avatar: image })
  await expect(account.setAvatar('data:text/html;base64,PGI+')).rejects.toThrow(
    '头像须为 PNG、JPEG 或 WebP 图片',
  )
})

test('用户名：经本机接口写入云端，状态中带用户名；云端读取失败时沿用上一次取得的值，退出后清除；超过上限时给出云端的原因，缺少时不请求云端', async () => {
  await account.login('me@example.com', PASSWORD)
  const deps = { cloud: account } as unknown as ApiRequestDeps
  const put = (body: unknown) =>
    handleCloudApi(
      new URL('http://x/api/cloud/name'),
      new Request('http://x/api/cloud/name', { method: 'PUT', body: JSON.stringify(body) }),
      deps,
    )
  const saved = await put({ name: ' 青学 ' })
  expect(await saved?.json()).toMatchObject({ state: 'signed_in', name: '青学' })
  expect(cloud.name).toBe('青学')

  cloud.me = 'down'
  expect(await account.state()).toMatchObject({ credits: null, name: '青学' })
  cloud.me = 'ok'

  const long = await put({ name: '字'.repeat(31) })
  expect(long?.status).toBe(400)
  expect(((await long?.json()) as { message: string }).message).toContain('用户名不超过 30 个字符')
  expect((await put({}))?.status).toBe(400)
  expect(cloud.name).toBe('青学')

  await account.logout()
  cloud.key = 'qyd_other_key'
  cloud.me = 'down'
  expect(await account.login('other@example.com', PASSWORD)).toMatchObject({ name: '' })
})

test('充值：读取活动、下单与查单；预计赠送不符时保留云端 409，缺少参数或金额无效时返回 400', async () => {
  await account.login('me@example.com', PASSWORD)
  const deps = { cloud: account } as unknown as ApiRequestDeps
  const call = (path: string, init?: RequestInit) =>
    handleCloudApi(new URL(`http://x${path}`), new Request(`http://x${path}`, init), deps)
  const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) })

  const offer = await call('/api/cloud/recharge')
  expect(offer?.headers.get('cache-control')).toBe('no-store')
  expect(await offer?.json()).toEqual(OFFER)
  const create = (amount: number, expectedBonusCredits: number) =>
    call('/api/cloud/recharge', post({ amount, expectedBonusCredits }))
  expect((await create(51, 0))?.status).toBe(409)
  expect(await (await create(10, 0))?.json()).toMatchObject({
    amount: 10,
    bonusCredits: 0,
    totalCredits: 10,
  })
  const created = await create(51, 3.57)
  expect(await created?.json()).toEqual({
    orderNo: 'QY20261104120000abcdef0123456789',
    codeUrl: 'weixin://wxpay/bizpayurl?pr=TEST',
    amount: 51,
    bonusCredits: 3.57,
    totalCredits: 54.57,
    expiresAt: '2026-11-04T04:05:00.000Z',
  })
  const status = await call('/api/cloud/recharge/QY20261104120000abcdef0123456789')
  expect(await status?.json()).toEqual({ status: 'paid' })

  const missing = await call('/api/cloud/recharge', post({}))
  expect(missing?.status).toBe(400)
  expect(await missing?.json()).toEqual({ error: 'invalid_request', message: '缺少充值金额' })
  const standard = await call('/api/cloud/recharge', post({ amount: 51 }))
  expect(standard?.status).toBe(200)
  expect(await standard?.json()).toMatchObject({ amount: 51, bonusCredits: 0, totalCredits: 51 })
  for (const expectedBonusCredits of [null, '0', -1]) {
    const invalid = await call('/api/cloud/recharge', post({ amount: 10, expectedBonusCredits }))
    expect(invalid?.status).toBe(400)
    expect(await invalid?.json()).toMatchObject({ error: 'invalid_request' })
  }
  const refused = await create(0, 0)
  expect(refused?.status).toBe(400)
  expect(await refused?.json()).toEqual({
    error: 'cloud',
    message: '账号服务返回 400：充值金额须为 1–10000 的整数（元）',
  })
})

test('兑换码：经本机接口兑换，返回得到的积分与余额已增加的账号状态；兑换码去掉首尾空白，缺少时不请求云端；云端拒绝时以 400 返回原因', async () => {
  await account.login('me@example.com', PASSWORD)
  const deps = { cloud: account } as unknown as ApiRequestDeps
  const redeem = (body: unknown) =>
    handleCloudApi(
      new URL('http://x/api/cloud/redeem'),
      new Request('http://x/api/cloud/redeem', { method: 'POST', body: JSON.stringify(body) }),
      deps,
    )

  const done = await redeem({ code: ' NEW2026 ' })
  expect(done?.status).toBe(200)
  expect(await done?.json()).toMatchObject({
    credits: 10,
    state: { state: 'signed_in', credits: 22.5 },
  })
  expect(cloud.redeemed).toEqual(['NEW2026'])

  for (const body of [{}, { code: '  ' }, { code: 1 }]) {
    const missing = await redeem(body)
    expect(missing?.status).toBe(400)
    expect(await missing?.json()).toEqual({ error: 'invalid_request', message: '缺少兑换码' })
  }
  expect(cloud.redeemed).toEqual(['NEW2026'])

  const unknown = await redeem({ code: 'NOPE' })
  expect(unknown?.status).toBe(400)
  expect(await unknown?.json()).toEqual({
    error: 'cloud',
    message: '账号服务返回 404：兑换码不存在',
  })
  await expect(account.redeem('USED2026')).rejects.toThrow('账号服务返回 409：兑换码已兑换完')
  expect(cloud.credits).toBe(22.5)
})

test('路由表：未配置云端时账号状态为 unavailable，其余路径（含带参数的路径）答复 404；已配置时不认识的路径与其他前缀交给下一个处理器', async () => {
  const call = (cloud: CloudAccount | null, path: string, method = 'GET') =>
    handleCloudApi(new URL(`http://x${path}`), new Request(`http://x${path}`, { method }), {
      cloud,
    } as unknown as ApiRequestDeps)
  expect(await (await call(null, '/api/cloud/state'))?.json()).toEqual({ state: 'unavailable' })
  for (const [path, method] of [
    ['/api/cloud/recharge', 'GET'],
    ['/api/cloud/recharge/QY1', 'GET'],
    ['/api/cloud/redeem', 'POST'],
    ['/api/cloud/unknown', 'GET'],
  ] as const) {
    const res = await call(null, path, method)
    expect(res?.status).toBe(404)
    expect(await res?.json()).toEqual({ error: 'unavailable', message: '未配置云端服务' })
  }
  expect(await call(account, '/api/cloud/unknown')).toBeNull()
  expect(await call(account, '/api/cloud/recharge/')).toBeNull()
  expect(await call(account, '/api/cloud/state', 'DELETE')).toBeNull()
  expect(await call(account, '/api/models')).toBeNull()
})

test('云端地址：去掉首尾空白与末尾斜杠；带路径或多个地址时报错', () => {
  expect(cloudOrigin({ QYWORK_CLOUD: ' http://localhost:8080/ ' })).toBe('http://localhost:8080')
  for (const raw of ['http://localhost:8080/v1', 'http://localhost:8080,http://127.0.0.1:8080']) {
    expect(() => cloudOrigin({ QYWORK_CLOUD: raw })).toThrow('QYWORK_CLOUD 须为云端服务的地址')
  }
})

/**
 * 原始失败形状：清单中的生成型号带上游协议与渠道规格（`protocol: 'example_videos'`、`channel: 'example'`），
 * 电脑端把它们写入配置，配置文件中可以读出云端的上游渠道、上游协议与渠道目录中的型号名称。
 */
test('生成型号：登录时写入云端生成协议与云端下发的规格，配置中没有上游协议、渠道规格与内部 id；清单中没有后标记已下架', async () => {
  cloud.media = true
  await account.login('me@example.com', PASSWORD)
  const media = live.providers[CLOUD_PROVIDER]?.media ?? {}
  expect(Object.keys(media)).toEqual([SEEDANCE_PUBLIC, CHANNEL_PUBLIC])
  expect(media[CHANNEL_PUBLIC]).toEqual({
    kind: 'qywork_videos',
    spec: {
      cloud: {
        spec: CHANNEL_SPEC,
        unit: 'request',
        unitPrice: { '480p': 1, '720p': 2 },
      },
    },
    displayName: '视频通道1-480/720p',
  })
  const written = await readFile(configPath(), 'utf8')
  for (const word of [
    'example_videos',
    'ark_videos',
    '"channel"',
    '"protocol"',
    'doubao-seedance-2-0-260128',
    CHANNEL_SAVED.label,
  ])
    expect(written).not.toContain(word)

  const { models } = await account.overview(50)
  expect(models.find((m) => m.output === 'video')).toMatchObject({
    id: SEEDANCE_PUBLIC,
    unit: 'second',
  })
  cloud.media = false
  await account.overview(50)
  expect(live.providers[CLOUD_PROVIDER]?.media?.[SEEDANCE_PUBLIC]?.delisted).toBe(true)
})

/**
 * 原始失败形状：对外编号不在本机生成目录中，参数表、素材上限与报价按云端协议的默认规格取得：没有参数、不接受参考图，
 * 按秒与按档位计价的型号发送前没有报价。
 */
test('生成型号：参数表、素材上限与报价取自云端下发的规格；按秒与按档位计价经规格中的计量参数名计算', async () => {
  cloud.media = true
  await account.login('me@example.com', PASSWORD)
  const media = live.providers[CLOUD_PROVIDER]?.media ?? {}
  const none = { images: 0, videos: 0 }

  // 渠道型号：按次、按分辨率档位定价，档位参数为 resolution，默认取第一个档位。
  const channel = lookupMediaModel(CHANNEL_PUBLIC, 'qywork_videos', media[CHANNEL_PUBLIC]?.spec)
  expect(channel.operations).toEqual(CHANNEL_SPEC.operations)
  expect(channel.params).toEqual(CHANNEL_SPEC.params)
  expect(channel.inputs).toMatchObject({ maxImages: 9, maxVideos: 0, transport: 'multipart' })
  expect(quoteMedia(channel, { resolution: '720p' }, none)).toEqual({ cost: 2, currency: 'CREDIT' })
  expect(quoteMedia(channel, {}, none)).toEqual({ cost: 1, currency: 'CREDIT' })

  // Seedance 2.0：按秒、按分辨率档位定价，时长参数为 duration。10 秒 720p × 0.2 积分。
  const seedance = lookupMediaModel(SEEDANCE_PUBLIC, 'qywork_videos', media[SEEDANCE_PUBLIC]?.spec)
  expect(seedance.params.map((p) => p.name)).toContain('duration')
  expect(quoteMedia(seedance, { duration: 10, resolution: '720p' }, none)).toEqual({
    cost: 2,
    currency: 'CREDIT',
  })
  expect(quoteMedia(seedance, { duration: 5, resolution: '4k' }, none)).toEqual({
    cost: 4,
    currency: 'CREDIT',
  })
})

/**
 * 原始失败形状：对话型号以对外编号列出后本机模型库中没有该 id，能力按未收录型号取得（没有思考档位、窗口为默认值），
 * 价格无法按倍率换算官方价。
 */
test('对外编号的对话型号：能力按清单的对应型号取得，与模型库中的该型号相同；价格按倍率换算官方价', async () => {
  cloud.publicChat = true
  await account.login('me@example.com', PASSWORD)
  expect(live.providers[CLOUD_PROVIDER]?.models[OPUS_PUBLIC]).toEqual({
    price: { scale: 0.6, currency: 'CREDIT' },
    displayName: '旗舰对话',
  })
  expect(live.catalog?.[catalogKey(OPUS_PUBLIC, 'anthropic_messages')]).toEqual({
    base: 'claude-opus-5-5',
    cloud: true,
  })
  const opus = lookupModel('claude-opus-5-5', 'anthropic_messages')
  const spec = modelSpecOf(live, { provider: CLOUD_PROVIDER, model: OPUS_PUBLIC })!
  expect(spec.catalogued).not.toBe(false)
  expect(spec.contextWindow).toBe(opus.contextWindow)
  expect(spec.maxOutputTokens).toBe(opus.maxOutputTokens)
  expect(spec.effortLevels).toEqual(opus.effortLevels)
  expect(spec.effortLevels.length).toBeGreaterThan(0)
  expect(spec.thinking).toBe(opus.thinking)
  expect(spec.pricing.currency).toBe('CREDIT')
  expect(spec.pricing.input).toBeCloseTo(opus.pricing.input! * 0.6, 6)
  expect(spec.pricing.output).toBeCloseTo(opus.pricing.output! * 0.6, 6)
  expect(spec.pricing.cacheRead).toBeCloseTo(opus.pricing.cacheRead! * 0.6, 6)
})
