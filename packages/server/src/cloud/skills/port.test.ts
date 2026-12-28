/**
 * 云端技能端口的 HTTP 实现：请求形状、传输超时、标记校验与错误分类。
 *
 * 覆盖范围：`cloud/skills/port.ts`。云端由 `fake-cloud.test-helper.ts` 在本进程内提供。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { parseSkillMarker, textFeatures } from '@qywork/ai'
import { CLOUD_PROVIDER } from '@qywork/core'
import type { QyConfig } from '@qywork/runtime'
import { type FakeCloud, startFakeCloud } from './fake-cloud.test-helper.ts'
import { cloudSkillPort } from './port.ts'

const GUIDE = '准备素材\n导出前运行 check_all.py\n检查字幕\n'

const clouds: FakeCloud[] = []
afterEach(() => {
  for (const c of clouds.splice(0)) c.stop()
})

function setup(apiKey = 'qyd_device') {
  const cloud = startFakeCloud({
    key: 'qyd_device',
    account: 'user-1',
    signingKey: new Uint8Array(32).fill(3),
    packages: { 'flow-demo': { 'SKILL.md': '# 流程\n', 'references/guide.md': GUIDE } },
  })
  clouds.push(cloud)
  return { cloud, ...connect(cloud.origin, apiKey) }
}

function connect(
  origin: string,
  apiKey: string,
  timeoutMs?: number,
  used: [string, number][] = [['flow-demo', 3]],
) {
  const config: QyConfig = {
    providers: {
      [CLOUD_PROVIDER]: {
        kind: 'openai_chat_completions',
        baseUrl: origin,
        apiKey,
        models: {},
      },
    },
  }
  const port = cloudSkillPort({
    config,
    origin,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    packages: [{ id: 'flow-demo', name: '流程', description: '演示流程' }],
    usedVersions: () => new Map(used),
  })
  return { config, port }
}

/** 通过真实 HTTP 连接控制响应头、分块和断流时机。 */
async function fetchScript(reply: (res: ServerResponse) => void, timeoutMs: number) {
  const server = createServer((_req, res) => reply(res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return await connect(origin, 'qyd_device', timeoutMs).port.script(
      'flow-demo',
      'scripts/demo.py',
    )
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('脚本响应传输', () => {
  test('分块下载总时长超过静默上限时仍取得完整脚本包', async () => {
    const result = await fetchScript((res) => {
      res.write('{"main":"demo.py","modules":{"demo.py":"')
      let sent = 0
      const timer = setInterval(() => {
        res.write('字')
        if (++sent === 12) res.end('"}}')
      }, 50)
      res.on('close', () => clearInterval(timer))
    }, 400)
    expect(result).toEqual({
      ok: true,
      // 云端的响应可以没有 data。
      value: { main: 'demo.py', modules: { 'demo.py': '字'.repeat(12) }, data: {} },
    })
  })

  test('等待响应头和正文停滞均报告无进展', async () => {
    for (const reply of [() => {}, (res: ServerResponse) => res.write('{')]) {
      const result = await fetchScript(reply, 500)
      expect(result).toMatchObject({ ok: false, code: 'unavailable' })
      if (!result.ok) expect(result.message).toContain('没有进展')
    }
  })

  test('响应正文中途断开与完整但无效的 JSON 分别报告', async () => {
    const broken = await fetchScript((res) => {
      res.writeHead(200, { 'content-length': '100' })
      res.end('{')
      res.socket?.end()
    }, 1_000)
    expect(broken).toMatchObject({ ok: false, code: 'unavailable' })
    if (!broken.ok) expect(broken.message).toContain('读取云端响应失败')

    for (const text of ['{', '{"main":"demo.py","modules":{}}']) {
      expect(await fetchScript((res) => res.end(text), 1_000)).toEqual({
        ok: false,
        code: 'unavailable',
        message: '云端技能接口的响应无法解析',
      })
    }
  })
})

describe('读取接口', () => {
  test('列举、读取与检索；读取的特征计数取标记中的计数，版本随请求发送', async () => {
    const { cloud, port } = setup()
    expect(port.packages).toEqual([{ id: 'flow-demo', name: '流程', description: '演示流程' }])
    expect(await port.files('flow-demo')).toEqual({
      ok: true,
      value: [
        { path: 'SKILL.md', size: Buffer.byteLength('# 流程\n') },
        { path: 'references/guide.md', size: Buffer.byteLength(GUIDE) },
      ],
    })
    const read = await port.read('flow-demo', 'references/guide.md', 2, 3)
    if (!read.ok) throw new Error(read.message)
    expect(read.value).toMatchObject({ path: 'references/guide.md', lines: 3, start: 2, end: 3 })
    expect(parseSkillMarker(read.value.marker)?.features).toEqual(read.value.features)
    expect(read.value.features).toEqual(textFeatures('导出前运行 check_all.py\n检查字幕'))
    const found = await port.search('flow-demo', {
      pattern: 'CHECK_(all|any)\\.py',
      ignoreCase: true,
      prefix: 'references',
      context: 0,
    })
    if (!found.ok) throw new Error(found.message)
    expect(found.value).toMatchObject({
      matches: [{ path: 'references/guide.md', lines: [2] }],
      snippets: [{ path: 'references/guide.md', start: 2, end: 2 }],
      truncated: false,
    })
    expect(found.value.snippets[0]?.features).toEqual(textFeatures('导出前运行 check_all.py'))
    expect(cloud.skillCalls).toContain('read path=references%2Fguide.md&start=2&end=3&version=3')
  })

  /**
   * 原始失败形状：读取、检索与脚本各自取最新版本，任务中途发布新版本后，同一任务前后取得两套规则。
   */
  test('版本取第一次响应中的版本并保持不变；已用过的版本被删除时改用最新版本', async () => {
    let latest = 5
    const removed = new Set<number>()
    const asked: (string | null)[] = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const version = new URL(req.url).searchParams.get('version')
        asked.push(version)
        if (version && removed.has(Number(version))) {
          const error = { code: 'skill_version_not_found', message: '没有该版本' }
          return Response.json({ error }, { status: 404 })
        }
        return Response.json({ version: Number(version ?? latest), files: [] })
      },
    })
    try {
      const origin = `http://127.0.0.1:${server.port}`
      const fresh = connect(origin, 'qyd_device', undefined, []).port
      await fresh.files('flow-demo')
      latest = 6
      await fresh.files('flow-demo')
      expect(asked.splice(0)).toEqual([null, '5'])

      removed.add(3)
      const resumed = connect(origin, 'qyd_device').port
      expect((await resumed.files('flow-demo')).ok).toBe(true)
      await resumed.files('flow-demo')
      expect(asked.splice(0)).toEqual(['3', null, '6'])
    } finally {
      await server.stop(true)
    }
  })

  test('读取接口的错误码原样作为失败类别', async () => {
    const { cloud, port } = setup()
    expect(await port.read('flow-demo', 'nope.md', 1)).toEqual({
      ok: false,
      code: 'skill_file_not_found',
      message: '文件不存在：nope.md',
    })
    expect(await port.read('flow-demo', 'references/guide.md', 2, 9)).toEqual({
      ok: false,
      code: 'skill_range_invalid',
      message: '行段超出文件范围：共 3 行',
    })
    cloud.granted.clear()
    expect(await port.files('flow-demo')).toEqual({
      ok: false,
      code: 'skill_not_granted',
      message: '未获得技能包的使用权益：flow-demo',
    })
  })

  test('未登录、密钥无效与连接失败归为 unavailable', async () => {
    const wrong = setup('qyd_other')
    expect(await wrong.port.files('flow-demo')).toEqual({
      ok: false,
      code: 'unavailable',
      message: '云端返回 401 未授权：设备密钥无效',
    })

    const signedOut = setup()
    delete signedOut.config.providers[CLOUD_PROVIDER]
    expect(await signedOut.port.files('flow-demo')).toEqual({
      ok: false,
      code: 'unavailable',
      message: '未登录云端账号',
    })

    const closed = setup()
    await closed.cloud.stop()
    const r = await closed.port.files('flow-demo')
    expect(r.ok ? null : [r.code, r.message.startsWith('无法连接云端：')]).toEqual([
      'unavailable',
      true,
    ])
  })
})
