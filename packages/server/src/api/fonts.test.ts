/**
 * 主机字体接口（`api/fonts.ts`）：字体目录表、注册表登记的字体文件、按字体名解析、按标识取字节、TTC 拆分结果、主机字体的族名
 * （按界面语言取的族名与全部语言的族名）、参数校验、未找到、缓存头、字体安装后下一次请求可见、字体平滑设置，以及在派发器中的注册；
 * 另覆盖 `api/font-subset.ts`：按文档用到的字裁剪、含图元文件的文档不裁剪。
 *
 * 系统字体取自本机 Windows 字体目录与注册表；用户字体目录指向临时目录，注册表中登记的用户字体照常进入索引。
 * 环境变量在任何请求之前设置：索引按首次请求时的目录清单建立。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDocx, p, r } from '@qywork/ooxml/docx/test-helper'
import {
  localFamilyName,
  readCmap,
  readFaces,
  readFamilyNames,
  readGlyphOutlines,
  tableBytes,
} from '@qywork/ooxml/font'
import { Store, upsertWorkspace } from '@qywork/store'
import { fontRoots, userFontDir } from '@qywork/tools'
import {
  faceBytes,
  fontSmoothing,
  handleFontsApi,
  hostFaces,
  readFileFaces,
  readSmoothingParameters,
  registeredFonts,
} from './fonts.ts'
import { type ApiDeps, handleApi } from './index.ts'

/** 本机字体用例只在 Windows 开发机上运行：GitHub Actions 的 Windows 映像缺少中文补充字体，Arial 的版本也不同。 */
const LOCAL_FONTS = process.platform === 'win32' && process.env.GITHUB_ACTIONS !== 'true'

describe('字体目录', () => {
  test('Windows 为系统目录与当前用户目录，环境变量缺失时略去对应目录', () => {
    const env = { WINDIR: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }
    expect(fontRoots('win32', env, 'C:\\Users\\u')).toEqual([
      'C:\\Windows\\Fonts',
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\Windows\\Fonts',
    ])
    expect(fontRoots('win32', {}, 'C:\\Users\\u')).toEqual([])
  })

  test('当前用户的字体目录在清单中；Windows 上缺少 LOCALAPPDATA 时为 null', () => {
    const env = { WINDIR: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }
    expect(userFontDir('win32', env, 'C:\\Users\\u')).toBe(
      fontRoots('win32', env, 'C:\\Users\\u')[1]!,
    )
    expect(userFontDir('win32', {}, 'C:\\Users\\u')).toBeNull()
    expect(userFontDir('darwin', {}, '/Users/u')).toBe('/Users/u/Library/Fonts')
    expect(userFontDir('linux', {}, '/home/u')).toBe('/home/u/.local/share/fonts')
  })

  test('合集的后续表目录位于字形数据之后时，按文件内偏移取得每个字体', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'font-offset-'))
    const path = join(dir, 'sample.ttc')
    const data = Buffer.alloc(100_000)
    data.write('ttcf')
    data.writeUInt32BE(0x10000, 4)
    data.writeUInt32BE(2, 8)
    for (const [i, at] of [32, 96_000].entries()) {
      data.writeUInt32BE(at, 12 + i * 4)
      data.writeUInt32BE(0x10000, at)
      data.writeUInt16BE(2, at + 4)
      data.write('head', at + 12)
      data.writeUInt32BE(128, at + 20)
      data.writeUInt32BE(54, at + 24)
      data.write('name', at + 28)
      data.writeUInt32BE(200 + i * 20, at + 36)
      data.writeUInt32BE(20, at + 40)
      Buffer.from([0, 0, 0, 1, 0, 18, 0, 3, 0, 1, 4, 9, 0, 1, 0, 2, 0, 0, 0, 65 + i]).copy(
        data,
        200 + i * 20,
      )
    }
    data.writeUInt32BE(0x5f0f3cf5, 128 + 12)
    data.writeUInt16BE(1000, 128 + 18)
    try {
      await writeFile(path, data)
      expect((await readFileFaces(path)).map((face) => face.local)).toEqual(['A', 'B'])
      await writeFile(path, data.subarray(0, 96008))
      await expect(readFileFaces(path)).rejects.toThrow('表目录')
    } finally {
      await rm(dir, { recursive: true })
    }
  })

  test('安卓只扫描系统字体目录，不使用 Linux 的用户目录', () => {
    expect(fontRoots('android', {}, '/data/app')).toEqual(['/system/fonts', '/product/fonts'])
    expect(userFontDir('android', {}, '/data/app')).toBeNull()
  })

  test('macOS 与 Linux 为系统目录与用户主目录下的字体目录', () => {
    expect(fontRoots('darwin', {}, '/Users/u')).toEqual([
      '/System/Library/Fonts',
      '/Library/Fonts',
      '/Users/u/Library/Fonts',
    ])
    expect(fontRoots('linux', {}, '/home/u')).toEqual([
      '/usr/share/fonts',
      '/usr/local/share/fonts',
      '/home/u/.local/share/fonts',
      '/home/u/.fonts',
    ])
  })
})

const get = (path: string, method = 'GET', workspaceRoot = '') => {
  const url = new URL(`http://127.0.0.1${path}`)
  return handleFontsApi(url, new Request(url.href, { method }), { workspaceRoot } as never)
}
const faces = async (name: string) => {
  const res = await get(`/api/fonts?name=${encodeURIComponent(name)}`)
  return { status: res?.status, body: (await res?.json()) as { faces: Face[] } }
}
const file = (name: string, id: string) =>
  get(`/api/fonts/file?name=${encodeURIComponent(name)}&id=${id}`)
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

interface Face {
  id: string
  bold: boolean
  italic: boolean
}

describe('注册表登记的字体文件', () => {
  test('绝对路径直接使用，文件名相对于系统字体目录；点阵字体等其他扩展名不列出', () => {
    expect(
      registeredFonts(
        [
          'arial.ttf',
          'C:\\ProgramData\\Kingsoft\\office6\\mtfont\\mtextra.ttf',
          'simsun.ttc',
          'SourceHanSans.OTF',
          'app850.fon',
          'modern.fon',
        ],
        'C:\\Windows\\Fonts',
      ),
    ).toEqual([
      'C:\\Windows\\Fonts\\arial.ttf',
      'C:\\ProgramData\\Kingsoft\\office6\\mtfont\\mtextra.ttf',
      'C:\\Windows\\Fonts\\simsun.ttc',
      'C:\\Windows\\Fonts\\SourceHanSans.OTF',
    ])
  })
})

/** WPS 安装的 MT Extra：只以绝对路径登记在 HKLM 的 Fonts 键中，字体目录中没有该文件。 */
const MT_EXTRA = 'C:\\ProgramData\\Kingsoft\\office6\\mtfont\\mtextra.ttf'

describe.skipIf(!LOCAL_FONTS)('本机字体', () => {
  let local = ''
  let userFonts = ''
  const previous = process.env.LOCALAPPDATA
  beforeAll(async () => {
    local = await mkdtemp(join(tmpdir(), 'qywork-fonts-'))
    process.env.LOCALAPPDATA = local
    userFonts = join(local, 'Microsoft', 'Windows', 'Fonts')
  })
  afterAll(async () => {
    if (previous === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = previous
    await rm(local, { recursive: true, force: true })
  })

  test('按中文名与英文名解析到同一个宋体，名称不区分大小写', async () => {
    const zh = await faces('宋体')
    expect(zh.status).toBe(200)
    expect(zh.body.faces).toHaveLength(1)
    expect(zh.body.faces[0]).toMatchObject({ bold: false, italic: false })
    expect(zh.body.faces[0]!.id).toMatch(/^[0-9a-f]{64}$/)
    expect((await faces('simsun')).body).toEqual(zh.body)
  })

  test('同一家族的粗体与斜体各返回一项', async () => {
    const { body } = await faces('Arial')
    expect(body.faces.map((f) => [f.bold, f.italic]).sort()).toEqual([
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ])
    expect(new Set(body.faces.map((f) => f.id)).size).toBe(4)
  })

  test('TTC 中的字体拆为独立 sfnt：字节可解析，家族名正确，哈希与标识一致，带长缓存头', async () => {
    for (const [name, family] of [
      ['宋体', 'SimSun'],
      ['新宋体', 'NSimSun'],
    ] as const) {
      const { body } = await faces(name)
      const id = body.faces[0]!.id
      const res = await file(name, id)
      expect(res?.status).toBe(200)
      expect(res?.headers.get('content-type')).toBe('font/ttf')
      expect(res?.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
      const bytes = new Uint8Array(await res!.arrayBuffer())
      expect(sha256(bytes)).toBe(id)
      expect(new DataView(bytes.buffer).getUint32(0)).toBe(0x00010000)
      const own = readFaces(bytes)
      expect(own).toHaveLength(1)
      expect(readFamilyNames(tableBytes(bytes, own[0]!, 'name'))).toContain(family)
    }
    expect((await faces('宋体')).body.faces[0]!.id).not.toBe(
      (await faces('新宋体')).body.faces[0]!.id,
    )
  })

  /**
   * 原始失败形状：远程访问时一份 Word 的主机字体按整套下发，宋体一项 18 MB。带 `doc` 时只含该文档用到的字形，
   * 字形编号与前进宽度不变；文档含图元文件时其中的文字无法读取，按整套下发。
   */
  test('带文档时按文档用到的字裁剪，度量不变；文档含图元文件时下发整套字体', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qywork-subset-'))
    await writeFile(join(dir, 'a.docx'), buildDocx({ body: p(r('永和九年')) }))
    await writeFile(
      join(dir, 'b.docx'),
      buildDocx({
        body: p(r('永和九年')),
        extra: [
          { id: 'rId9', type: 'image', name: 'media/image1.emf', content: new Uint8Array(8) },
        ],
      }),
    )
    const { body } = await faces('宋体')
    const id = body.faces[0]!.id
    const full = new Uint8Array(await (await file('宋体', id))!.arrayBuffer())
    const fetch = async (doc: string) => {
      const path = `/api/fonts/file?name=${encodeURIComponent('宋体')}&id=${id}&doc=${doc}&v=1`
      const res = await get(path, 'GET', dir)
      expect(res?.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
      return new Uint8Array(await res!.arrayBuffer())
    }
    const sub = await fetch('a.docx')
    expect(sub.length).toBeLessThan(full.length / 8)
    const a = readGlyphOutlines(full, readFaces(full)[0]!)!
    const b = readGlyphOutlines(sub, readFaces(sub)[0]!)!
    const glyph = (bytes: Uint8Array, ch: string) =>
      readCmap(tableBytes(bytes, readFaces(bytes)[0]!, 'cmap'))(ch.codePointAt(0)!)
    for (const ch of ['永', '和', 'A', '1']) {
      const g = glyph(full, ch)
      expect(b.outline(g)).toEqual(a.outline(g))
      expect(b.advance(g)).toBe(a.advance(g))
    }
    expect(a.outline(glyph(full, '龘')).length).toBeGreaterThan(0)
    expect(await fetch('b.docx')).toEqual(full)
    const outside = `/api/fonts/file?name=${encodeURIComponent('宋体')}&id=${id}&doc=../x.docx&v=1`
    expect((await get(outside, 'GET', dir))?.status).toBe(422)
  })

  test('单个字体文件按原字节下发', async () => {
    const { body } = await faces('黑体')
    const res = await file('黑体', body.faces[0]!.id)
    const original = readFileSync(join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts', 'simhei.ttf'))
    expect(new Uint8Array(await res!.arrayBuffer())).toEqual(new Uint8Array(original))
  })

  test('族名：按界面语言取每个字体的族名，没有该语言时取英文名；另列全部语言的族名（小写）', async () => {
    const nameTable = (file: string, index = 0) => {
      const bytes = new Uint8Array(
        readFileSync(join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts', file)),
      )
      return tableBytes(bytes, readFaces(bytes)[index]!, 'name')
    }
    expect(localFamilyName(nameTable('simsun.ttc'), 0x0804)).toBe('宋体')
    expect(localFamilyName(nameTable('simsun.ttc'), 0x0409)).toBe('SimSun')
    // 微软正黑体只有繁体中文与英文名称：中文（简体）界面中取英文名。
    expect(localFamilyName(nameTable('msjh.ttc'), 0x0804)).toBe('Microsoft JhengHei')
    expect(localFamilyName(nameTable('msjh.ttc'), 0x0404)).toBe('微軟正黑體')
    const res = await get('/api/fonts/families')
    expect(res?.status).toBe(200)
    const body = (await res!.json()) as { local: string[]; names: string[]; language: number }
    expect(body.local).toContain('Arial')
    // `language` 为 `local` 所按的界面语言：简体中文界面中宋体的族名为「宋体」。
    expect(body.local.includes('宋体')).toBe(body.language === 0x0804)
    expect(body.names).toContain('simsun')
    expect(body.names).toContain('宋体')
    expect(body.names).toContain('arial')
    expect(body.local.includes('宋体') !== body.local.includes('SimSun')).toBe(true)
    expect([...body.local].sort()).toEqual(body.local)
  })

  test.skipIf(!existsSync(MT_EXTRA))(
    '只登记在注册表中的字体进入索引，界面接口与候选脚本都能取得',
    async () => {
      const list = await hostFaces('MT Extra')
      expect(list.map((f) => f.path)).toEqual([MT_EXTRA])
      const bytes = await faceBytes(list[0]!)
      expect(new Uint8Array(bytes)).toEqual(new Uint8Array(readFileSync(MT_EXTRA)))
      const { status, body } = await faces('mt extra')
      expect(status).toBe(200)
      expect(body.faces).toEqual([{ id: sha256(bytes), bold: false, italic: false }])
      const families = (await (await get('/api/fonts/families'))!.json()) as { names: string[] }
      expect(families.names).toContain('mt extra')
    },
  )

  test('主机上没有的字体名与不匹配的标识返回 404', async () => {
    expect((await faces('qywork 不存在的字体')).status).toBe(404)
    expect((await file('qywork 不存在的字体', '0'.repeat(64)))?.status).toBe(404)
    expect((await file('宋体', '0'.repeat(64)))?.status).toBe(404)
  })

  test('字体安装到用户字体目录后，下一次请求即可见', async () => {
    expect((await faces('Qywkt')).status).toBe(404)
    await mkdir(userFonts, { recursive: true })
    const arial = new Uint8Array(readFileSync(join(process.env.WINDIR ?? '', 'Fonts', 'arial.ttf')))
    await writeFile(join(userFonts, 'qywkt.ttf'), renameFamily(arial, 'Arial', 'Qywkt'))
    const { status, body } = await faces('Qywkt')
    expect(status).toBe(200)
    const res = await file('Qywkt', body.faces[0]!.id)
    const bytes = new Uint8Array(await res!.arrayBuffer())
    expect(readFamilyNames(tableBytes(bytes, readFaces(bytes)[0]!, 'name'))).toEqual(['Qywkt'])
  })
})

/** 把 `name` 表中等长的家族名逐字节替换（Mac Roman 与 UTF-16BE 两种写法），得到一个本机未安装的家族。 */
function renameFamily(bytes: Uint8Array, from: string, to: string): Uint8Array {
  const out = bytes.slice()
  const table = tableBytes(out, readFaces(out)[0]!, 'name')
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0))
  const utf16 = (s: string) => ascii(s).flatMap((c) => [0, c])
  for (const [a, b] of [
    [ascii(from), ascii(to)],
    [utf16(from), utf16(to)],
  ] as const) {
    for (let i = 0; i + a.length <= table.length; i++) {
      if (a.every((x, k) => table[i + k] === x)) table.set(b, i)
    }
  }
  return out
}

describe('参数校验', () => {
  test('字体名含路径形状或控制字符时两个接口均返回 422', async () => {
    const id = '0'.repeat(64)
    for (const name of [
      '../simsun.ttc',
      'Fonts/simsun.ttc',
      'C:\\Windows\\Fonts\\simsun.ttc',
      '..',
      '',
      '  ',
      'a\u0000b',
    ]) {
      expect((await get(`/api/fonts?name=${encodeURIComponent(name)}`))?.status).toBe(422)
      expect((await file(name, id))?.status).toBe(422)
    }
    expect((await get('/api/fonts'))?.status).toBe(422)
  })

  test('标识不是 64 位小写十六进制时返回 422', async () => {
    for (const id of ['abc', 'A'.repeat(64), `../${'0'.repeat(61)}`, `${'0'.repeat(63)}/`]) {
      expect((await file('宋体', encodeURIComponent(id)))?.status).toBe(422)
    }
    expect((await get('/api/fonts/file?name=Arial'))?.status).toBe(422)
  })

  test('其他方法与其他路径不由本模块处理', async () => {
    expect(await get('/api/fonts?name=Arial', 'POST')).toBe(null)
    expect(await get('/api/fonts/other?name=Arial')).toBe(null)
  })

  test('派发器已注册本模块', async () => {
    const store = new Store({ path: ':memory:' })
    upsertWorkspace(store, '/ws/demo', 'demo')
    const url = new URL('http://127.0.0.1/api/fonts?name=..')
    const res = await handleApi(url, new Request(url.href), { store } as unknown as ApiDeps)
    expect(res?.status).toBe(422)
  })
})

describe('字体平滑', () => {
  test('平滑开启且方式为 ClearType 时下发对比度；标准方式、关闭与没有 ClearType 的平台为 null', () => {
    expect(fontSmoothing({ enabled: true, type: 2, contrast: 1400 })).toEqual({
      clearType: { contrast: 1400 },
    })
    expect(fontSmoothing({ enabled: true, type: 1, contrast: 1400 })).toEqual({ clearType: null })
    expect(fontSmoothing({ enabled: false, type: 2, contrast: 1400 })).toEqual({ clearType: null })
    expect(fontSmoothing(null)).toEqual({ clearType: null })
    expect(readSmoothingParameters('darwin')).toBe(null)
    expect(readSmoothingParameters('linux')).toBe(null)
  })

  test.skipIf(!LOCAL_FONTS)('Windows 上按系统的当前设置下发，不需要字体名', async () => {
    const res = await get('/api/fonts/smoothing')
    expect(res?.status).toBe(200)
    const body = (await res!.json()) as { clearType: { contrast: number } | null }
    expect(body).toEqual(fontSmoothing(readSmoothingParameters()))
    if (body.clearType) {
      expect(Number.isInteger(body.clearType.contrast)).toBe(true)
      expect(body.clearType.contrast).toBeGreaterThanOrEqual(1000)
      expect(body.clearType.contrast).toBeLessThanOrEqual(2200)
    }
  })
})
