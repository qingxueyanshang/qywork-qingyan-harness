/** iOS 签名脚本的 Git 工具。真实仓库只由测试端创建，工具上下文没有 Node、Bun 或命令接口。 */
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

test('便携 Git 在无进程环境读取打包历史、暂存和工作树，拒绝非项目路径', async () => {
  const root = mkdtempSync(join(tmpdir(), 'portable-git-'))
  const git = (...argv: string[]) => {
    const p = Bun.spawnSync(['git', ...argv], {
      cwd: root,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'no-config') },
    })
    if (p.exitCode) throw new Error(p.stderr.toString())
  }
  git('init', '-q', '-b', 'main')
  git('config', 'core.autocrlf', 'false')
  const put = (s: string) => writeFileSync(join(root, '内容.txt'), s)
  put('原始')
  git('add', '.')
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', '首次提交')
  git('gc', '--prune=now', '--quiet')
  put('暂存')
  git('add', '.')
  put('改动')
  const entry = join(import.meta.dir, 'git-entry.ts')
  const js = await Bun.build({
    entrypoints: [entry],
    files: {
      [entry]: `export {gitReadTool} from '../Local/git.ts';export {deliver} from '../Local/native.ts'`,
    },
    target: 'browser',
    format: 'cjs',
  })
  const module = {
    exports: {} as typeof import('../Local/git.ts') & typeof import('../Local/native.ts'),
  }
  runInNewContext(await js.outputs[0]!.text(), {
    module,
    exports: module.exports,
    TextEncoder,
    TextDecoder,
    __qyNative: (raw: string) => {
      const q = JSON.parse(raw)
      if (q.op === 'git.digest')
        return JSON.stringify({
          value: createHash(q.width === 20 ? 'sha1' : 'sha256')
            .update(new Uint8Array(q.bytes))
            .digest('hex'),
        })
      expect(['readBytes', 'list']).toContain(q.op)
      expect(q.root).toBe('project')
      expect(q.path).not.toContain('..')
      queueMicrotask(() => {
        let reply: object
        try {
          const path = join(root, q.path)
          const value =
            q.op === 'list'
              ? readdirSync(path, { withFileTypes: true }).map((d) => ({
                  name: d.name,
                  kind: d.isDirectory() ? 'dir' : 'file',
                }))
              : { bytes: Array.from(readFileSync(path)) }
          reply = { done: true, value }
        } catch (err) {
          reply = { failure: { code: (err as NodeJS.ErrnoException).code, message: '文件不存在' } }
        }
        module.exports.deliver(q.id, JSON.stringify(reply))
      })
      return '{}'
    },
  })
  const read = (action: string, path?: string) =>
    module.exports.gitReadTool.fn({ action, path }, {
      workspaceRoot: 'project',
      signal: new AbortController().signal,
    } as never)
  expect((await read('branches')).message).toContain('* main')
  expect((await read('log')).message).toContain('首次提交')
  expect((await read('staged', '内容.txt')).message).toContain('-原始\n+暂存')
  expect((await read('diff', '内容.txt')).message).toContain('-暂存\n+改动')
  for (const path of ['../a', '.agents/mcp.json', '.git/config', '/tmp/a'])
    expect((await read('diff', path)).status).toBe('failure')
})
