/** 覆盖 send.ts、receive.ts 与 packet.ts：不可变区间、错误终止、内存淘汰与并发。 */
import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { BLOCK, ENCODING, HEADER, PACKET, RETENTION_MS } from './packet.ts'
import { PacketReceiver, requestPacket } from './receive.ts'
import { PacketSender } from './send.ts'

const image = randomBytes(160000).toString('base64')
const payload = (tag: string) =>
  JSON.stringify({
    memory: `项目记忆：${tag}`,
    frames: [image, image],
    tools: ['a', 'b'],
    result: `🚩${tag}`,
  })
const room = () => new PacketReceiver(4 << 20, 1 << 20)
function envelope(body: string | Buffer, h: Record<string, string>) {
  const bytes = Buffer.from(body)
  const packet = requestPacket(new Headers({ ...h, 'content-length': String(bytes.length) }))
  if (!packet || packet instanceof Response) throw Error('缺少有效元数据')
  return { packet, bytes }
}

function channel(receiver = room()) {
  const sender = new PacketSender()
  const delivered: string[] = []
  const sent: ReturnType<typeof envelope>[] = []
  async function send(text: string, owner = 'a', domain = 'd', scope = 'scope') {
    return sender.send(text, scope, true, null, async (body, h) => {
      const entry = envelope(body, h)
      sent.push(entry)
      const { bytes, packet } = entry
      const result = await receiver.restore(packet, owner, domain, bytes)
      if (result instanceof Response) return result
      expect(result.equals(Buffer.from(text))).toBe(true)
      delivered.push(text)
      const res = new Response(null)
      receiver.remember(packet, owner, domain, result, res)
      return res
    })
  }
  return { sent, send, delivered, sender, receiver }
}

test('正文前部改变后复用图片，重复请求可不传新增正文，目标保持逐字节一致', async () => {
  const c = channel()
  for (const t of ['甲', '乙加长', '乙加长']) expect((await c.send(payload(t))).ok).toBe(true)
  expect(c.sent[1]?.bytes.length).toBeLessThan(64000)
  expect(c.sent[2]?.bytes.length).toBeLessThan(512)
  expect(c.delivered).toHaveLength(3)
})

test('长文本内相同块按原顺序连续复用，不因重复块拆成大量区间', async () => {
  const c = channel(new PacketReceiver(16 << 20, 8 << 20))
  const body = JSON.stringify({ input: 'a'.repeat(4 << 20), tail: 'v1' })
  await c.send(body)
  await c.send(body)
  await c.send(body.replace('v1', 'v2'))
  const [full, same, changed] = c.sent
  expect(same?.bytes.length).toBe(HEADER + 8)
  expect(same?.bytes.readUInt32LE(48)).toBe(1)
  expect(changed?.bytes.length).toBeLessThan(full!.bytes.length)
  expect(changed?.bytes.readUInt32LE(48)).toBe(2)
})

test('已取消的请求不进入压缩或发送', async () => {
  const compress = Bun.zstdCompress
  let calls = 0
  try {
    Bun.zstdCompress = (...args) => {
      calls++
      return compress(...args)
    }
    await expect(
      new PacketSender().send(
        payload('停止'),
        'desk',
        true,
        AbortSignal.abort(Error('停止')),
        async () => {
          throw Error('不应发送')
        },
      ),
    ).rejects.toThrow('停止')
    expect(calls).toBe(0)
  } finally {
    Bun.zstdCompress = compress
  }
})

test('同一基准派生的 32 笔并发各自还原；不同账号、设备、分支不能借用回执', async () => {
  const c = channel()
  await c.send(payload('原始'))
  await Promise.all(Array.from({ length: 32 }, (_, i) => c.send(payload(`请求 ${i}`))))
  expect(new Set(c.delivered).size).toBe(33)
  for (const [owner, domain] of [
    ['b', 'd'],
    ['b', 'e'],
  ] as const) {
    const n = c.sent.length
    await c.send(payload('跨域'), owner, domain)
    expect(c.sent.length - n).toBe(2)
    expect(c.sent.at(-1)?.bytes.readUInt32LE(48)).toBe(0)
  }
  await c.send(payload('副本'), 'b', 'e', 'copy')
  expect(c.sent.at(-1)?.bytes.readUInt32LE(48)).toBe(0)
  expect(c.delivered).toHaveLength(36)
})

test('只有明确的本次未受理回执才补齐一次，普通冲突、超时、停止和正文错误都不补传', async () => {
  const c = channel()
  await c.send(payload('首笔'))
  for (const status of [400, 409, 422, 500, 504]) {
    let sends = 0
    const r = await c.sender.send(payload('续接'), 'scope', true, null, async () => {
      sends++
      return new Response(null, { status, headers: { [PACKET]: 'miss.unknown' } })
    })
    expect(r.status).toBe(status)
    expect(sends).toBe(1)
  }
  let sends = 0
  await expect(
    c.sender.send(payload('续接'), 'scope', true, null, async () => {
      sends++
      throw Error('断开')
    }),
  ).rejects.toThrow('断开')
  await expect(
    c.sender.send(payload('停止'), 'scope', true, AbortSignal.abort(Error('停止')), async () => {
      sends++
      return new Response()
    }),
  ).rejects.toThrow('停止')
  expect(sends).toBe(1)
  const miss = await c.sender.send(payload('缺失'), 'scope', true, null, async (body, h) => {
    sends++
    return new Response(null, {
      status: 409,
      headers: { [PACKET]: `miss.${envelope(body, h).packet.id}` },
    })
  })
  expect(miss.status).toBe(409)
  expect(sends).toBe(3)
})

test('身份额度、全局额度和过期淘汰只使后续请求补齐一次', async () => {
  const c = channel(new PacketReceiver(900000, 450000))
  const one = payload('一')
  await c.send(one)
  await c.send(one, 'a', 'd', 'b')
  await c.send(one)
  expect(c.sent).toHaveLength(4)
  await c.send(one, 'b', 'd', 'c')
  await c.send(one, 'c', 'd', 'd')
  await c.send(one)
  expect(c.sent).toHaveLength(8)
  const saved = Date.now
  try {
    const time = saved()
    Date.now = () => time + RETENTION_MS + 10
    await c.send(one)
    expect(c.sent.at(-1)?.bytes.readUInt32LE(48)).toBe(0)
  } finally {
    Date.now = saved
  }
  expect(c.delivered).toHaveLength(7)
})

test('限制声明、帧窗口、原长和区间数，拒绝损坏、分层与尾随帧', async () => {
  const c = channel()
  await c.send('x'.repeat(2 << 20))
  const { bytes, packet } = c.sent[0]!
  const wrong = Buffer.from(bytes)
  wrong[0] = 1 - (bytes[0] ?? 0)
  const huge = Buffer.from(bytes)
  huge[HEADER + 5] = 120
  const count = Buffer.from(bytes)
  count.writeUInt32LE(0xffffffff, 48)
  for (const v of [
    wrong,
    huge,
    count,
    bytes.subarray(0, -1),
    Buffer.concat([bytes, await Bun.zstdCompress('')]),
  ]) {
    expect(await c.receiver.restore(packet, 'a', 'd', v)).toBeInstanceOf(Response)
  }
  expect(await c.receiver.restore({ ...packet, size: BLOCK }, 'a', 'd', bytes)).toBeInstanceOf(
    Response,
  )
  for (const encoding of [ENCODING, 'gzip', `${ENCODING},gzip`])
    expect(requestPacket(new Headers({ 'content-encoding': encoding }))).toBeInstanceOf(Response)
})
