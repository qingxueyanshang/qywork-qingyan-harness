#!/usr/bin/env bun
/**
 * 联调用的安卓模拟器（API 36，x86_64，无窗口）。
 *
 *   bun run apps/android/scripts/emulator.ts start        安装缺少的组件、创建 AVD、启动并等待就绪
 *   bun run apps/android/scripts/emulator.ts stop
 *   bun run apps/android/scripts/emulator.ts adb <参数…>   对该模拟器执行 adb
 */

import { spawn } from 'node:child_process'
import { existsSync, openSync, writeSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { adb, emulator, ensureToolchain, env, HOME, output, SYSTEM_IMAGE } from './toolchain.ts'

const AVD = 'QyWork'
const PORT = 5580
export const SERIAL = `emulator-${PORT}`
const BOOT_TIMEOUT_MS = 300_000

const CONFIG = `AvdId=${AVD}
avd.ini.displayname=${AVD}
abi.type=x86_64
hw.cpu.arch=x86_64
hw.cpu.ncore=4
hw.ramSize=4096
hw.lcd.width=1080
hw.lcd.height=2340
hw.lcd.density=420
hw.keyboard=yes
hw.gpu.enabled=yes
hw.gpu.mode=software
hw.camera.front=none
hw.camera.back=none
hw.audioInput=no
hw.audioOutput=no
disk.dataPartition.size=8G
image.sysdir.1=${SYSTEM_IMAGE.replaceAll(';', '/')}/
tag.id=google_apis
tag.display=Google APIs
vm.heapSize=384
showDeviceFrame=no
`

const LOG = join(HOME, 'emulator.log')
const LOG_LIMIT = 1024 * 1024

export const device = (...args: string[]) => output([adb, '-s', SERIAL, ...args])

async function ready(): Promise<boolean> {
  return (await device('shell', 'getprop', 'sys.boot_completed').catch(() => '')).trim() === '1'
}

async function start(): Promise<void> {
  await ensureToolchain({ emulator: true })
  if (await ready()) return
  const data = join(HOME, 'avd', `${AVD}.avd`)
  if (!existsSync(join(data, 'config.ini'))) {
    await mkdir(data, { recursive: true })
    await Bun.write(
      join(HOME, 'avd', `${AVD}.ini`),
      `avd.ini.encoding=UTF-8\npath=${data}\ntarget=android-36\n`,
    )
    await Bun.write(join(data, 'config.ini'), CONFIG)
  }
  await output([adb, 'start-server'])
  // 模拟器须在本脚本退出后继续运行，由独立的 `run` 进程持有。
  const holder = spawn(process.execPath, [import.meta.path, 'run'], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  })
  const deadline = Date.now() + BOOT_TIMEOUT_MS
  while (!(await ready())) {
    if (holder.exitCode !== null) throw new Error(`模拟器已退出，见 ${LOG}`)
    if (Date.now() > deadline) throw new Error(`模拟器未在限时内就绪，见 ${LOG}`)
    await Bun.sleep(2000)
  }
  holder.unref()
}

/**
 * 运行模拟器直到退出，只记录输出的前 `LOG_LIMIT` 字节：出错时模拟器会持续输出同一条错误，
 * 不限量会占满磁盘。
 */
async function hold(): Promise<void> {
  const log = openSync(LOG, 'w')
  const child = spawn(
    emulator,
    [
      ...[
        '-avd',
        AVD,
        '-port',
        String(PORT),
        '-gpu',
        'software',
        '-feature',
        '-Vulkan',
        '-no-window',
      ],
      ...['-no-snapshot', '-no-audio', '-no-boot-anim', '-no-metrics'],
    ],
    { env: env as NodeJS.ProcessEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let written = 0
  const record = (chunk: Buffer) => {
    if (written < LOG_LIMIT) written += writeSync(log, chunk.subarray(0, LOG_LIMIT - written))
  }
  child.stdout.on('data', record)
  child.stderr.on('data', record)
  process.exitCode = await new Promise<number>((done) =>
    child.once('exit', (code) => done(code ?? 1)),
  )
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'start') {
    await start()
    process.stdout.write(`模拟器已就绪：${SERIAL}\n`)
  } else if (command === 'run') {
    await hold()
  } else if (command === 'stop') {
    await device('emu', 'kill')
  } else if (command === 'adb') {
    const child = Bun.spawn([adb, '-s', SERIAL, ...args], {
      env,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    process.exitCode = await child.exited
  } else {
    process.stderr.write('用法：emulator.ts start | stop | adb <参数…>\n')
    process.exitCode = 2
  }
}
