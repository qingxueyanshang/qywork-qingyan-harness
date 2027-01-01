/** 覆盖 paths.ts、files.ts 和 search.ts 处理安卓授权目录时的权限、读写校验与检索。 */
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { openBatchBudget, type ToolContext } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import {
  editFileTool,
  fileVersionHash,
  listDirTool,
  readFileTool,
  readHashes,
  writeFileTool,
} from '../files.ts'
import { MobileOfficePort } from '../office/port.ts'
import {
  PathEscapeError,
  PathNotFoundError,
  ProtectedPathError,
  resolveInWorkspace,
  resolveWritablePath,
  rootsOf,
} from '../paths.ts'
import { globTool, grepTool } from '../search.ts'
import { treeFs } from './tree-fs.ts'

const id = 'a'.repeat(64)

interface Fixture {
  ctx: ToolContext
  original: string
  attachment: string
  transfer: string
  revoked: boolean
  revokeOn?: 'list' | 'read'
  beforeWrite?: (path: string) => Promise<void>
  afterRead?: (local: string) => Promise<void>
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function entry(path: string) {
  const info = await stat(path)
  return {
    name: basename(path),
    kind: info.isDirectory() ? 'dir' : 'file',
    size: info.size,
    mtimeMs: info.mtimeMs,
  }
}

async function fixture(run: (f: Fixture) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'tree-tools-')))
  const original = join(dir, 'original')
  const attachment = join(dir, 'attachment.txt')
  await mkdir(original)
  await writeFile(attachment, '附件')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const home = process.env.QYWORK_HOME!
  const socket = process.env.QYWORK_HOST_SOCKET
  const fetch = globalThis.fetch
  try {
    Object.defineProperty(process, 'platform', { value: 'android' })
    process.env.QYWORK_HOME = dir
    process.env.QYWORK_HOST_SOCKET = join(dir, 'socket')
    const ctx: ToolContext = {
      workspaceRoot: treeFs.root(id),
      conversationId: 'cv_tree',
      runId: 'rn_tree',
      model: 'test',
      contextWindow: 200_000,
      density: DEFAULT_DENSITY,
      vision: null,
      state: openBatchBudget(new Map(), Infinity, 0),
      sink: null,
      port: () => null,
      signal: new AbortController().signal,
      emit: () => {},
      requestPermission: async () => ({ allowed: true }),
      unrestrictedPaths: true,
      additionalDirectories: [dir],
      readOnlyRoots: [attachment],
    }
    const f: Fixture = {
      ctx,
      original,
      attachment,
      transfer: join(dir, 'tree-transfer'),
      revoked: false,
    }
    // 只替代宿主的请求端点。原目录与项目标识分离，字节仍通过 treeFs 的临时文件传递。
    globalThis.fetch = (async (url, init) => {
      expect(url).toBe('http://host/tree')
      const req = JSON.parse(String(init?.body))
      expect(req.id).toBe(id)
      expect(req.path).not.toMatch(/(?:^|\/)\.\.(?:\/|$)|^[/]|\\/)
      const error = (code: string) => Response.json({ code, message: code }, { status: 403 })
      if (req.op === f.revokeOn) f.revoked = true
      if (f.revoked) return error('EACCES')
      const abs = join(original, req.path)
      const file = join(f.transfer, req.file ?? '')
      try {
        if (req.op === 'stat') return Response.json(await entry(abs))
        if (req.op === 'list') {
          const names = await readdir(abs)
          return Response.json(await Promise.all(names.map((name) => entry(join(abs, name)))))
        }
        if (req.op === 'mkdir') await mkdir(abs)
        else if (req.op === 'read') {
          const bytes = await readFile(abs)
          const offset = req.offset ?? 0
          await writeFile(file, bytes.subarray(offset, offset + (req.length ?? bytes.length)), {
            flag: 'wx',
          })
          await f.afterRead?.(file)
        } else if (req.op === 'write') {
          await f.beforeWrite?.(abs)
          const bytes = await readFile(file)
          if (req.expected === undefined) await writeFile(abs, bytes, { flag: 'wx' })
          else {
            if (req.expected !== sha(await readFile(abs))) return error('ESTALE')
            await writeFile(abs, bytes)
          }
        } else throw new Error(`未实现的宿主请求：${req.op}`)
        return Response.json({})
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (!code) throw err
        return error(code)
      }
    }) as typeof fetch
    await run(f)
    if (existsSync(f.transfer)) expect(await readdir(f.transfer)).toEqual([])
  } finally {
    globalThis.fetch = fetch
    Object.defineProperty(process, 'platform', platform)
    process.env.QYWORK_HOME = home
    if (socket === undefined) delete process.env.QYWORK_HOST_SOCKET
    else process.env.QYWORK_HOST_SOCKET = socket
  }
}

test('授权根及缺失的父目录无需私有副本，面板按字面路径解析，附件只读', async () => {
  await fixture(async ({ ctx, original, attachment, transfer }) => {
    const root = ctx.workspaceRoot
    const roots = rootsOf(ctx)
    const literal = { mustExist: true, literal: true, followFinalSymlink: false }
    await writeFile(join(original, 'a%20b.md'), '原文')
    expect(await resolveInWorkspace(root, 'a/..', literal)).toBe(root)
    expect(await resolveInWorkspace(root, 'a%20b.md', literal)).toBe(join(root, 'a%20b.md'))
    for (const resolvePath of [resolveInWorkspace, resolveWritablePath]) {
      expect(await resolvePath(roots, root, literal)).toBe(root)
      expect(await resolvePath(roots, '未建/a/b', { followFinalSymlink: false })).toBe(
        join(root, '未建/a/b'),
      )
      await expect(resolvePath(roots, '未建/a/b', literal)).rejects.toBeInstanceOf(
        PathNotFoundError,
      )
      for (const outside of ['%252e%252e%252fsecret', treeFs.root('b'.repeat(64)), transfer]) {
        await expect(resolvePath(roots, outside)).rejects.toBeInstanceOf(PathEscapeError)
      }
    }
    expect(await resolveInWorkspace(roots, attachment, literal)).toBe(attachment)
    await expect(resolveWritablePath(roots, attachment)).rejects.toBeInstanceOf(PathEscapeError)
    await expect(resolveWritablePath(roots, '.qy/team.json')).rejects.toBeInstanceOf(
      ProtectedPathError,
    )
    expect(existsSync(root)).toBe(false)
    expect(await readFile(attachment, 'utf8')).toBe('附件')
  })
})

test('撤权后解析现有文件与新文件均失败，不改用私有同名路径', async () => {
  await fixture(async (f) => {
    const root = f.ctx.workspaceRoot
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'a.md'), '私有文件')
    f.revoked = true
    for (const resolvePath of [resolveInWorkspace, resolveWritablePath]) {
      await expect(resolvePath(root, '.', { mustExist: true })).rejects.toThrow('EACCES')
      await expect(resolvePath(root, 'a.md', { mustExist: true })).rejects.toThrow('EACCES')
      await expect(resolvePath(root, 'a/b.md')).rejects.toThrow('EACCES')
    }
    await expect(listDirTool.fn({}, f.ctx)).rejects.toThrow('EACCES')
    await expect(readFileTool.fn({ path: 'a.md' }, f.ctx)).rejects.toThrow('EACCES')
    await expect(
      writeFileTool.fn({ path: 'b.md', mode: 'create', content: 'b' }, f.ctx),
    ).rejects.toThrow('EACCES')
    await expect(globTool.fn({ pattern: '**/*' }, f.ctx)).rejects.toThrow('EACCES')
    await expect(grepTool.fn({ pattern: '文件' }, f.ctx)).rejects.toThrow('EACCES')
    expect(await readdir(root)).toEqual(['a.md'])
  })
})

test('授权文件交接完成前撤权或交接内容截断时不向使用方交付临时路径', async () => {
  await fixture(async (f) => {
    const abs = join(f.ctx.workspaceRoot, '批号.txt')
    await writeFile(join(f.original, '批号.txt'), '原件批号')
    const received: string[] = []
    const consume = () =>
      treeFs.withFile(abs, async (local) => received.push(await readFile(local, 'utf8')))
    f.afterRead = async () => {
      f.revoked = true
    }
    await expect(consume()).rejects.toMatchObject({ code: 'EACCES' })
    f.revoked = false
    f.afterRead = (file) => writeFile(file, '原件')
    await expect(consume()).rejects.toMatchObject({ code: 'ESTALE' })
    expect(received).toEqual([])
    delete f.afterRead
    await consume()
    expect(received).toEqual(['原件批号'])
  })
})

test('原件读取中取消，不返回已取消的内容或登记覆盖权限', async () => {
  await fixture(async (f) => {
    const controller = new AbortController()
    const path = '批号.txt'
    await writeFile(join(f.original, path), '甲')
    f.afterRead = async () => controller.abort()
    await expect(
      readFileTool.fn({ path }, { ...f.ctx, signal: controller.signal }),
    ).rejects.toThrow()
    expect(readHashes(f.ctx).get(join(f.ctx.workspaceRoot, path))).toBeNull()
  })
})

test('外部改动替换了同长度的无效字节，不能按相同的解码结果覆盖原件', async () => {
  await fixture(async ({ ctx, original }) => {
    const path = '批号.txt'
    const file = join(original, path)
    const before = Buffer.from([97, 255])
    const changed = Buffer.from([97, 254])
    await writeFile(file, before)
    expect((await readFileTool.fn({ path }, ctx)).data?.content).toBe('1\ta�')
    await writeFile(file, changed)
    const out = await writeFileTool.fn({ path, mode: 'overwrite', content: '错误覆盖' }, ctx)
    expect(out.errorKind).toBe('stale_write')
    expect(await readFile(file)).toEqual(changed)
    expect(readHashes(ctx).get(join(ctx.workspaceRoot, path))).toBe(sha(before))
    expect(await fileVersionHash(join(ctx.workspaceRoot, path))).toBe(sha(changed))
  })
})

test('目录检索使用原件，保留过滤、行号、上下文及检索后定位', async () => {
  await fixture(async ({ ctx, original }) => {
    const path = '源文件/文档.md'
    await mkdir(ctx.workspaceRoot, { recursive: true })
    await writeFile(join(ctx.workspaceRoot, '私有.md'), 'needle')
    await mkdir(join(original, '源文件'))
    await mkdir(join(original, 'dist'))
    await writeFile(join(original, 'dist/忽略.md'), 'needle')
    await writeFile(join(original, '源文件/另外.txt'), 'needle')
    await writeFile(join(original, path), '开头\r\nNeedle 甲\r\n末尾')
    expect((await listDirTool.fn({}, ctx)).data?.entries).toEqual(['源文件/'])
    for (const pattern of ['**/*.md', '源文件/*.md']) {
      const out = await globTool.fn({ pattern }, ctx)
      expect(out.data).toMatchObject({ files: [path], scanComplete: true })
    }
    const search = await grepTool.fn(
      { pattern: 'need.e', case_insensitive: true, glob: '*.md', context: 1 },
      ctx,
    )
    expect(search.data).toMatchObject({
      engine: 'builtin',
      scanComplete: true,
      matches: [`${path}\n1-开头\n2:Needle 甲\n3-末尾`],
      read_file_args: { path, range: { line: 2 } },
    })
    openBatchBudget(ctx.state, Infinity, 0)
    expect((await readFileTool.fn({ path }, ctx)).data?.focusLine).toBe(2)
    const direct = await grepTool.fn({ pattern: '甲', path: join(ctx.workspaceRoot, path) }, ctx)
    expect(direct.data?.matches).toEqual([`${path}:2:Needle 甲`])
    await expect(globTool.fn({ pattern: '../**/*.md' }, ctx)).rejects.toBeInstanceOf(
      PathEscapeError,
    )
    expect(await readdir(ctx.workspaceRoot)).toEqual(['私有.md'])
  })
})

test('遍历过程中撤权不返回空的成功结果', async () => {
  await fixture(async (f) => {
    await writeFile(join(f.original, 'a.md'), 'needle')
    f.revokeOn = 'list'
    await expect(globTool.fn({ pattern: '*.md' }, f.ctx)).rejects.toThrow('EACCES')
    f.revoked = false
    f.revokeOn = 'read'
    await expect(grepTool.fn({ pattern: 'needle' }, f.ctx)).rejects.toThrow('EACCES')
  })
})

test('新建、重名追加、编辑和覆盖只作用于原目录，按实际路径登记正文版本', async () => {
  await fixture(async ({ ctx, original, attachment }) => {
    const path = '文档/目录/内容.md'
    const file = join(original, path)
    const abs = join(ctx.workspaceRoot, path)
    const content = '\uFEFF标题\r\n目标\r\n目标\r\n'
    const args = { mode: 'create', path, content }
    expect((await writeFileTool.fn(args, ctx)).fileChanges?.[0]).toMatchObject({
      path,
      changeType: 'created',
    })
    expect(await readFile(file, 'utf8')).toBe(content)
    expect(readHashes(ctx).get(abs)).toBe(await fileVersionHash(abs))
    expect((await writeFileTool.fn({ ...args, on_conflict: 'error' }, ctx)).errorKind).toBe(
      'file_exists',
    )
    expect((await writeFileTool.fn({ ...args, content: '副本' }, ctx)).data?.path).toBe(
      '文档/目录/内容-2.md',
    )
    expect(await readFile(join(original, '文档/目录/内容-2.md'), 'utf8')).toBe('副本')
    expect((await listDirTool.fn({}, ctx)).data?.entries).toEqual(['文档/'])
    const edit = {
      path,
      edits: [{ old_string: '目标', new_string: '多行\n中文', replace_all: true }],
    }
    expect((await editFileTool.fn(edit, ctx)).status).toBe('success')
    expect(await readFile(file, 'utf8')).toBe('\uFEFF标题\r\n多行\r\n中文\r\n多行\r\n中文\r\n')
    await writeFile(file, content)
    const overwrite = { path, mode: 'overwrite', content: '覆盖\n正文' }
    expect((await writeFileTool.fn(overwrite, ctx)).errorKind).toBe('stale_write')
    expect((await editFileTool.fn(edit, ctx)).errorKind).toBe('stale_write')
    const read = await readFileTool.fn({ path: abs, range: { offset: 2, limit: 1 } }, ctx)
    expect(read.data?.content).toBe('2\t目标')
    expect((await writeFileTool.fn(overwrite, ctx)).status).toBe('success')
    expect(await readFile(file, 'utf8')).toBe('覆盖\r\n正文')
    expect((await readFileTool.fn({ path: attachment }, ctx)).data?.content).toBe('1\t附件')
    await expect(writeFileTool.fn({ ...overwrite, path: attachment }, ctx)).rejects.toBeInstanceOf(
      PathEscapeError,
    )
    expect(existsSync(ctx.workspaceRoot)).toBe(false)
  })
})

test('无法无损解码时拒绝局部编辑，整份覆盖按原始字节核对；二进制不登记正文版本', async () => {
  await fixture(async ({ ctx, original }) => {
    const path = '外部.txt'
    const file = join(original, path)
    const raw = Buffer.from([97, 255])
    await writeFile(file, raw)
    expect((await readFileTool.fn({ path }, ctx)).data?.content).toBe('1\ta�')
    const edit = await editFileTool.fn({ path, edits: [{ old_string: 'a', new_string: 'b' }] }, ctx)
    expect(edit.errorKind).toBe('unsupported_encoding')
    expect(await readFile(file)).toEqual(raw)
    expect((await writeFileTool.fn({ path, mode: 'overwrite', content: '更正' }, ctx)).status).toBe(
      'success',
    )
    expect(await readFile(file, 'utf8')).toBe('更正')
    await writeFile(join(original, '数据.bin'), Buffer.from([0, 1, 2]))
    expect((await readFileTool.fn({ path: '数据.bin' }, ctx)).status).toBe('failure')
    expect(readHashes(ctx).get(join(ctx.workspaceRoot, '数据.bin'))).toBeNull()
  })
})

test('同一文件的并发局部编辑串行写入；宿主复核失败时保留外部修改', async () => {
  await fixture(async (f) => {
    const { ctx, original } = f
    const file = join(original, 'a.txt')
    await writeFile(file, '甲乙')
    const edit = (path: string, old_string: string, new_string: string) =>
      editFileTool.fn({ path, edits: [{ old_string, new_string }] }, ctx)
    const results = await Promise.all([edit('a.txt', '甲', '丙'), edit('./a.txt', '乙', '丁')])
    expect(results.map((r) => r.status)).toEqual(['success', 'success'])
    expect(await readFile(file, 'utf8')).toBe('丙丁')
    expect(readHashes(ctx).get(join(ctx.workspaceRoot, 'a.txt'))).toBeNull()
    f.beforeWrite = (path) => writeFile(path, '外部改动')
    expect((await edit('a.txt', '丙', '戊')).errorKind).toBe('stale_write')
    expect(await readFile(file, 'utf8')).toBe('外部改动')
  })
})

test('移动文档仅在端口已启用且支持原件格式时提示 read_office', async () => {
  await fixture(async ({ ctx, original }) => {
    for (const path of ['表格.xlsx', '报告.docx', '幻灯片.pptx', '模板.dotx']) {
      await writeFile(join(original, path), Buffer.from([80, 75, 0, 1]))
      for (const enabled of [true, false]) {
        const port = ((key: unknown) =>
          key === MobileOfficePort ? { enabled: () => enabled } : null) as ToolContext['port']
        const out = await readFileTool.fn({ path }, { ...ctx, port })
        expect(out.message.includes('read_office')).toBe(enabled && !path.endsWith('.dotx'))
        expect(out.message).not.toContain('view_office')
      }
    }
  })
})

test('授权目录中的 PDF 在二进制检测前提取文字', async () => {
  await fixture(async ({ ctx, original }) => {
    const body = 'BT /F1 12 Tf 10 30 Td (Source) Tj ET'
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
    ]
    let pdf = '%PDF-1.4\n'
    const offsets = objects.map((value, i) => {
      const at = pdf.length
      pdf += `${i + 1} 0 obj\n${value}\nendobj\n`
      return `${String(at).padStart(10, '0')} 00000 n \n`
    })
    const xref = pdf.length
    pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    await writeFile(join(original, '文本.pdf'), pdf)
    const out = await readFileTool.fn({ path: '文本.pdf' }, ctx)
    expect(out.data?.content).toBe('1\tSource')
    await writeFile(join(original, '扫描.pdf'), pdf.replace('Source', '      '))
    const port = ((key: unknown) =>
      key === MobileOfficePort ? { enabled: () => true } : null) as ToolContext['port']
    const scan = await readFileTool.fn({ path: '扫描.pdf' }, { ...ctx, port })
    expect(scan.message).toContain('没有文字层')
    expect(scan.message).not.toContain('view_office')
  })
})

test('图片返回原图字节；音视频回执使用树路径、源 MIME 和读取时的字节摘要', async () => {
  await fixture(async ({ ctx, original, transfer }) => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    await writeFile(join(original, '图.png'), Buffer.from(png, 'base64'))
    expect((await readFileTool.fn({ path: '图.png' }, ctx)).data?.images).toEqual([
      { data: png, mime: 'image/png' },
    ])
    const density = {
      ...ctx.density,
      audio: {
        tokensPerSecond: 10,
        maxSeconds: 60,
        maxDataUrlBytes: 65536,
        maxDecodedBytes: 65536,
      },
      video: { referenceTokens: 16, accepts: { minSeconds: 0, maxSeconds: 60, maxBytes: 65536 } },
    }
    const box = (type: string, ...parts: Buffer[]) => {
      const head = Buffer.alloc(8)
      const body = Buffer.concat(parts)
      head.writeUInt32BE(body.length + 8)
      head.write(type, 4)
      return Buffer.concat([head, body])
    }
    const movie = Buffer.alloc(100)
    movie.writeUInt32BE(1000, 12)
    movie.writeUInt32BE(4500, 16)
    const track = Buffer.alloc(84)
    track.writeInt32BE(65536, 40)
    track.writeUInt32BE(640 * 65536, 76)
    track.writeUInt32BE(360 * 65536, 80)
    const bytes = box('moov', box('mvhd', movie), box('trak', box('tkhd', track)))
    for (const [name, key, mime] of [
      ['声.m4a', 'audios', 'audio/mp4'],
      ['片.mp4', 'videos', 'video/mp4'],
    ] as const) {
      await writeFile(join(original, name), bytes)
      const out = await readFileTool.fn({ path: `./${name}` }, { ...ctx, density })
      expect(out.data?.[key]).toEqual([
        {
          path: join(ctx.workspaceRoot, name),
          mime,
          version: `sha256:${sha(bytes)}`,
          meta: expect.objectContaining({ seconds: 4.5, bytes: bytes.length }),
        },
      ])
      expect(await readdir(transfer)).toEqual([])
    }
    expect(existsSync(ctx.workspaceRoot)).toBe(false)
  })
})
