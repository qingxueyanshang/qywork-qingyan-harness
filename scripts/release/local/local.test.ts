/** 覆盖范围：快照边界、分发合同、架构检查、Tauri 实签与篡改检测。 */
import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configuration, manifest } from './contract.ts'
import { x64 } from './inspect.ts'
import { tools } from './process.ts'
import { inputsAt } from './snapshot.ts'

const head = '1'.repeat(40)
const web = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  .publicKey.export({ type: 'spki', format: 'der' })
  .toString('base64')
const env = {
  QYWORK_UPDATE_CHANNEL: 'preview',
  QYWORK_BUILD_NUMBER: '9301',
  QYWORK_WEB_PUBLIC_KEY: web,
  QYWORK_PREVIEW_TOKEN: '2'.repeat(64),
  QYWORK_UPDATER_PUBLIC_KEY: 'placeholder',
  TAURI_SIGNING_PRIVATE_KEY: 'placeholder',
  QYWORK_UPDATE_COMMIT: head,
  QYWORK_UPDATE_NOTES: '第一行\n第二行',
  QYWORK_UPDATE_KIND: 'patch',
}

test('快照保留未提交的内容，不收录已删除的文件、环境配置和私钥', () => {
  const dir = mkdtempSync(join(tmpdir(), 'source-'))
  const names = [
    'VERSION',
    'package.json',
    '未提交.ts',
    'deleted.ts',
    '.env.production',
    'private.key',
  ]
  writeFileSync(join(dir, 'VERSION'), '1.2.3\n')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ packageManager: `bun@${Bun.version}` }))
  for (const name of names.slice(2)) if (name !== 'deleted.ts') writeFileSync(join(dir, name), 'A')
  const first = inputsAt(dir, names)
  expect(Object.keys(first.files)).toEqual(names.slice(0, 3))
  writeFileSync(join(dir, '未提交.ts'), 'B')
  expect(first.files['未提交.ts']!.toString()).toBe('A')
  expect(inputsAt(dir, names).sha256).not.toBe(first.sha256)
  writeFileSync(join(dir, 'package.json'), '{}')
  expect(() => inputsAt(dir, names)).toThrow('Bun')
})

test('拒绝不匹配的提交、错误的构建号与无效配置，正式构建不传内测凭据', () => {
  for (const change of [
    { QYWORK_UPDATE_CHANNEL: 'beta' },
    { QYWORK_BUILD_NUMBER: '0' },
    { QYWORK_BUILD_NUMBER: '02' },
    { QYWORK_BUILD_NUMBER: '2100000001' },
    { QYWORK_PREVIEW_TOKEN: 'invalid' },
    { QYWORK_WEB_PUBLIC_KEY: 'invalid' },
    { QYWORK_UPDATE_COMMIT: 'a'.repeat(40) },
    { QYWORK_UPDATE_NOTES: ' ' },
    { QYWORK_UPDATE_KIND: 'web' },
    { TAURI_SIGNING_PRIVATE_KEY: '' },
  ])
    expect(() => configuration({ ...env, ...change }, head)).toThrow()
  const config = configuration(
    { ...env, QYWORK_UPDATE_CHANNEL: 'stable', QYWORK_UPDATE_KIND: 'release' },
    head,
  )
  expect(config.compile).not.toHaveProperty('QYWORK_PREVIEW_TOKEN')
  expect(config.compile).not.toHaveProperty('TAURI_SIGNING_PRIVATE_KEY')
  expect(config.metadata.kind).toBe('release')
  expect(tools()).not.toHaveProperty('WSLENV')
})

test('清单按目标区分 deb 和 AppImage，并保留安装文件摘要和多行说明', () => {
  const config = configuration(env, head)
  const exe = 'QyWork_1.2.3_x64-setup.exe',
    img = 'QyWork_1.2.3_amd64.AppImage',
    deb = 'QyWork_1.2.3_amd64.deb'
  const asset = { bytes: 123, sha256: '1'.repeat(64), signature: 'signature' }
  const win = manifest('windows', '1.2.3', config.metadata, { [exe]: asset })
  expect(win.platforms['windows-x86_64']).toEqual({
    signature: asset.signature,
    url: `https://qywork.io/download/updates/preview/windows/9301/${exe}`,
  })
  expect(win.platforms['windows-x86_64-nsis']).toEqual(win.platforms['windows-x86_64'])
  expect(win.files).toEqual({ [exe]: { bytes: 123, sha256: asset.sha256 } })
  expect(win).toMatchObject({
    version: '1.2.3',
    build: 9301,
    commit: head,
    kind: 'patch',
    channel: 'preview',
    notes: env.QYWORK_UPDATE_NOTES,
  })
  const linux = manifest('linux', '1.2.3', config.metadata, {
    [img]: asset,
    [deb]: { ...asset, signature: 'deb' },
  })
  expect(linux.platforms['linux-x86_64-deb']).toEqual({
    signature: 'deb',
    url: `https://qywork.io/download/updates/preview/linux/9301/${deb}`,
  })
  expect(linux.platforms['linux-x86_64']).toEqual(linux.platforms['linux-x86_64-appimage'])
  expect(linux.platforms['linux-x86_64']!.url.endsWith(img)).toBe(true)
  expect(() => manifest('linux', '1.2.3', config.metadata, { [img]: asset })).toThrow()
})

test('外壳架构取自 PE 或 ELF 文件头，不使用安装包文件名', () => {
  const pe = Buffer.alloc(80)
  pe.write('MZ')
  pe.writeUInt32LE(64, 60)
  pe.write('PE', 64)
  pe.writeUInt16LE(0x8664, 68)
  expect(x64(pe, true)).toBe(true)
  pe.writeUInt16LE(0xaa64, 68)
  expect(x64(pe, true)).toBe(false)
  const elf = Buffer.alloc(20)
  elf.writeUInt32BE(0x7f454c46)
  elf[4] = 2
  elf[5] = 1
  elf[18] = 62
  expect(x64(elf, false)).toBe(true)
  elf[18] = 183
  expect(x64(elf, false)).toBe(false)
})

test('Tauri 临时签名通过验签，文件或受信注释变化后拒绝', () => {
  const cwd = join(import.meta.dir, '../../..')
  const dir = mkdtempSync(join(tmpdir(), 'sign-'))
  const key = join(dir, 'test.key'),
    file = join(dir, 'package.bin')
  const cli = ['node', 'apps/desktop/node_modules/@tauri-apps/cli/tauri.js', 'signer']
  function run(cmd: string[], extra: NodeJS.ProcessEnv = {}) {
    return Bun.spawnSync(cmd, {
      cwd,
      env: { ...tools(), ...extra },
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    }).exitCode
  }
  expect(run([...cli, 'generate', '--ci', '--write-keys', key])).toBe(0)
  writeFileSync(file, 'original')
  expect(
    run([...cli, 'sign', file], {
      TAURI_SIGNING_PRIVATE_KEY: readFileSync(key, 'utf8').trim(),
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '',
    }),
  ).toBe(0)
  const verify = () =>
    run(['node', 'scripts/release/local/verify.mjs', file], {
      QYWORK_UPDATER_PUBLIC_KEY: readFileSync(`${key}.pub`, 'utf8').trim(),
    })
  expect(verify()).toBe(0)
  writeFileSync(file, 'changed')
  expect(verify()).not.toBe(0)
  writeFileSync(file, 'original')
  const sig = Buffer.from(readFileSync(`${file}.sig`, 'utf8').trim(), 'base64')
    .toString()
    .replace('trusted comment: timestamp:', 'trusted comment: invalid:')
  writeFileSync(`${file}.sig`, Buffer.from(sig).toString('base64'))
  expect(verify()).not.toBe(0)
}, 20000)
