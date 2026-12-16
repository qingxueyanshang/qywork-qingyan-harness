/**
 * 命令通过独立的执行器启动，避免创建进程阻塞服务。初次启动先于端口监听，
 * Windows 上命令及其常驻后代不得持有服务的监听句柄。
 *
 * **边界**：
 * - **没有 runner 时直接 spawn**（`qy exec` 一次性执行、测试进程均属此类）。
 *   这些进程中没有监听 socket，没有可继承的句柄，无需经由 runner。
 * - runner 只转发字节，不解析命令、不判定权限：裁决在 `policy.ts`，沙箱在
 *   `spawnGuarded`，这里只负责决定由谁作为父进程。
 * - 执行器异常退出时结束其持有的调用。下次启动命令时才重建执行器，不重发旧命令。
 *   显式停止后不再重建。
 */

import { killTree } from './process/tree.ts'

/** `collectProcess` / `killTree` 实际使用的成员。Bun 的 Subprocess 直接满足该接口。 */
export interface ProcessLike {
  readonly pid: number
  readonly exited: Promise<number>
  readonly exitCode: number | null
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  kill(): void
}

/**
 * 进程标准输入的写端。只有启动时请求了输入管道的进程才有，见 `spawnGuarded` 的 `input`。
 * 进程退出之后写入不报错、不生效：命令的结束由退出码记账，不由输入写端判断。
 */
export interface ProcessInput {
  write(bytes: Uint8Array): void
  /** 关闭写端，程序随之读取到输入结束。 */
  end(): void
}

/** 包装 Bun 的输入写端。管道在进程退出后关闭，此后的写入与关闭按 `ProcessInput` 的约定忽略。 */
export function sinkInput(sink: Bun.FileSink): ProcessInput {
  const quietly = (work: () => unknown): void => {
    try {
      void Promise.resolve(work()).catch(() => {})
    } catch {}
  }
  return {
    write: (bytes) =>
      quietly(() => {
        sink.write(bytes)
        return sink.flush()
      }),
    end: () => quietly(() => sink.end()),
  }
}

interface SpawnRequest {
  t: 'spawn'
  id: number
  argv: string[]
  cwd?: string
  env?: Record<string, string | undefined>
  /** 非 Windows 上自成进程组，按进程树终止时才能终止整个进程组（理由同 `spawnGuarded`）。 */
  detached: boolean
  /** 保留标准输入管道，经 `InputRequest` 写入。缺省关闭标准输入。 */
  input: boolean
}
/** 向某个调用的标准输入写入 `d`（base64），`end` 为真时随后关闭写端。 */
interface InputRequest {
  t: 'input'
  id: number
  d?: string
  end?: boolean
}
interface KillRequest {
  t: 'kill'
  id: number
}
/**
 * 读端不再需要这条流。**runner 收到后只停止转发，仍持续读空管道**：
 * 停止读取会使仍持有写端的后台进程在管道写满时阻塞，而这些进程正是用户需要保留的。
 */
interface DetachRequest {
  t: 'detach'
  id: number
  ch: 'out' | 'err'
}
type Request = SpawnRequest | InputRequest | KillRequest | DetachRequest

type Reply =
  | { t: 'pid'; id: number; pid: number }
  | { t: 'out'; id: number; d: string }
  | { t: 'err'; id: number; d: string }
  /** 该管道已真正关闭（所有继承写端的进程都已关闭写端）。 */
  | { t: 'eof'; id: number; ch: 'out' | 'err' }
  | { t: 'exit'; id: number; code: number }
  | { t: 'fail'; id: number; message: string }

/** 一个尚未结束的调用：两条流的写端与退出结果的解析器。 */
interface Pending {
  /**
   * 两条流的写端。收到 EOF 或读端自行 cancel 之后置为 `null`。
   *
   * **置为 null 之后不能再入队**：向已关闭或已弃用的 controller 调用 `enqueue` 会抛出异常，
   * 而此处是 IPC 回调，异常无人捕获。
   */
  streams: {
    out: ReadableStreamDefaultController<Uint8Array> | null
    err: ReadableStreamDefaultController<Uint8Array> | null
  }
  exited: boolean
  settle: (code: number) => void
  reject: (e: Error) => void
  pid: (n: number) => void
}

/** 启动 runner 的一侧。 */
export interface CommandRunner {
  spawn(input: {
    argv: string[]
    cwd?: string
    env?: Record<string, string | undefined>
    detached: boolean
    /** 保留标准输入管道，返回值的 `input` 为其写端；缺省关闭标准输入，`input` 为 null。 */
    input?: boolean
  }): Promise<ProcessLike & { input: ProcessInput | null }>
  stop(): void
}

const B64 = {
  encode: (u: Uint8Array) => Buffer.from(u).toString('base64'),
  decode: (s: string) => new Uint8Array(Buffer.from(s, 'base64')),
}

/**
 * 启动命令执行器。初次启动在绑定监听端口之前。
 *
 * `argv` 由调用方提供：从源码直接运行时为 `[bun, <入口>.ts, 'runner']`，打包后为
 * `[qy, 'runner']`。本模块不推测自身的安装方式。
 */
export function startCommandRunner(argv: string[]): CommandRunner {
  const pending = new Map<number, Pending>()
  let next = 1
  let stopped = false

  /** 退出码与两条流都结束后才删除该记录，否则后到达的消息无法找到对应的调用。 */
  const reap = (id: number, p: Pending): void => {
    if (p.exited && !p.streams.out && !p.streams.err) pending.delete(id)
  }

  function launch() {
    return Bun.spawn(argv, {
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
      /*
       * Windows 上非 detached 的子进程加入父进程的作业对象，父进程结束即被一并终止：sidecar 崩溃时 runner
       * 随之结束，`leave` 不执行，运行中命令的 shell 被终止而它启动的程序继续运行。detached 的 runner
       * 没有控制台，它启动的进程须带 `windowsHide`，见 `runCommandRunner`。
       */
      detached: process.platform === 'win32',
      ipc(raw) {
        const msg = raw as Reply
        const p = pending.get(msg.id)
        if (!p) return
        if (msg.t === 'pid') p.pid(msg.pid)
        else if (msg.t === 'out' || msg.t === 'err') p.streams[msg.t]?.enqueue(B64.decode(msg.d))
        else if (msg.t === 'eof') {
          closeQuietly(p.streams[msg.ch])
          p.streams[msg.ch] = null
          reap(msg.id, p)
        } else if (msg.t === 'fail') {
          pending.delete(msg.id)
          p.reject(new Error(msg.message))
        } else {
          /*
           * **进程退出时不关闭流。**
           *
           * 关闭后读端立即收到 EOF，「进程已退出但后代仍持有写端」这一状态
           * 在直接 spawn 的路径上可见、在 runner 路径上永远不可见：
           * `collectProcess` 的 `backgroundHeld` 因此始终为 false，
           * 而它是「后台仍有进程在运行」这一提示的唯一来源。
           * 何时结束读取由读端决定（`collectProcess` 排空时限到达即 cancel），这里只如实转发。
           */
          p.exited = true
          p.settle(msg.code)
          reap(msg.id, p)
        }
      },
      onExit(proc, code, signal) {
        if (active !== proc) return
        active = null
        const reason = signal ? `信号 ${signal}` : `退出码 ${code ?? '未知'}`
        const error = new Error(`命令执行器已退出（${reason}）`)
        for (const [, p] of pending) {
          closeQuietly(p.streams.out)
          closeQuietly(p.streams.err)
          p.reject(error)
        }
        pending.clear()
      },
    })
  }

  let active: ReturnType<typeof launch> | null = launch()
  return {
    async spawn(input) {
      if (stopped) throw new Error('命令执行器已停止')
      // 首次 await 前同步完成替换；并发请求共用一个执行器。旧句柄不能向新进程发送控制消息。
      active ??= launch()
      const child = active
      const id = next++
      const send = (req: Request) => {
        if (active === child && pending.has(id)) child.send(req)
      }
      const streams: Pending['streams'] = { out: null, err: null }
      // 读端放弃读取时通知 runner 停止转发该流。只发送一次：置为 null 之后
      // 该流不会再次 cancel。
      const pipe = (ch: 'out' | 'err') =>
        new ReadableStream<Uint8Array>({
          start: (c) => {
            streams[ch] = c
          },
          cancel: () => {
            const p = pending.get(id)
            if (!p) return
            p.streams[ch] = null
            send({ t: 'detach', id, ch })
            reap(id, p)
          },
        })
      const stdout = pipe('out')
      const stderr = pipe('err')
      let exitCode: number | null = null
      const pidReady = Promise.withResolvers<number>()
      const exited = Promise.withResolvers<number>()
      // 并非每个调用方都等待退出码（启动后不再跟踪的调用）。runner 退出时此处会 reject，
      // 而未处理的 rejection 会使整个进程退出，因此先注册一个空处理器。
      void exited.promise.catch(() => {})
      pending.set(id, {
        streams,
        exited: false,
        pid: pidReady.resolve,
        reject: (e) => {
          pidReady.reject(e)
          exited.reject(e)
        },
        settle: (code) => {
          exitCode = code
          exited.resolve(code)
        },
      })
      try {
        send({
          t: 'spawn',
          id,
          argv: input.argv,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.env ? { env: input.env } : {}),
          detached: input.detached,
          input: input.input === true,
        })
      } catch (error) {
        pending.delete(id)
        throw error
      }

      const pid = await pidReady.promise
      return {
        pid,
        stdout,
        stderr,
        exited: exited.promise,
        get exitCode() {
          return exitCode
        },
        kill: () => send({ t: 'kill', id }),
        input:
          input.input === true
            ? {
                write: (bytes) => send({ t: 'input', id, d: B64.encode(bytes) }),
                end: () => send({ t: 'input', id, end: true }),
              }
            : null,
      }
    },
    stop() {
      stopped = true
      active?.kill()
    },
  }
}

function closeQuietly(c: ReadableStreamDefaultController<Uint8Array> | null): void {
  if (!c) return
  try {
    c.close()
  } catch {
    // 读端已 cancel（`collectProcess` 达到输出上限时会出现这种情况）。
  }
}

/**
 * runner 一侧的主循环。由 CLI 的隐藏子命令进入，不作为单独的可执行文件：
 * 打包后没有可单独运行的脚本，只有一个二进制文件。
 */
export function runCommandRunner(): void {
  /**
   * 输出尚未收取完毕的调用。
   *
   * **进程退出后不立即删除**：管道可能仍被后代进程持有，此时读端或者等到真正的 EOF，
   * 或者放弃读取（`detach`），两者都发生在退出之后。
   */
  interface Call {
    proc: { pid: number; kill(): void }
    /** 标准输入的写端；启动时未请求或已关闭时为 null。 */
    stdin: ProcessInput | null
    /** 读端已放弃的流：不再转发，但继续读空；停止读取会使仍在写入的进程阻塞。 */
    dropped: { out: boolean; err: boolean }
    exited: boolean
    open: number
  }
  const live = new Map<number, Call>()
  const reply = (msg: Reply) => process.send?.(msg)

  /*
   * 父进程退出后随之退出，退出前终止尚未退出的命令的进程树。
   *
   * 父进程正常停止时自行终止这些命令（前台命令随本轮停止，后台命令由任务表的 `stopAll` 终止）。
   * 父进程被直接终止时（崩溃，或桌面外壳请求停止后超时）该路径不执行，而命令在非 Windows 平台上以 detached
   * 启动、自成会话，runner 在 Windows 上以 detached 启动，都不随父进程结束，此处是唯一仍在运行的一方。
   * 已退出的命令留下的后代进程不终止：它们是命令有意启动的服务，父进程正常停止时同样保留，
   * 且不持有监听句柄，不占用端口。
   *
   * 两条判据都需要：IPC 通道关闭是正常退出路径；父进程被强制终止时该事件不一定到达，
   * 因此另外轮询父进程 pid。
   *
   * 终止信号同样经由 `leave` 退出。终端发出的 SIGINT（Ctrl-C）与 SIGHUP（关闭终端）送达整个前台
   * 进程组，runner 与父进程同时收到；runner 按默认动作退出时，父进程一侧对这些命令的等待随之以错误结束
   * （`startCommandRunner` 的 `onExit`），父进程随后执行的停止路径不再终止它们。
   */
  const leave = (): void => {
    for (const c of live.values()) if (!c.exited) killTree(c.proc)
    process.exit(0)
  }
  process.on('disconnect', leave)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, leave)
  const parent = process.ppid
  const watch = setInterval(() => {
    try {
      process.kill(parent, 0)
    } catch {
      clearInterval(watch)
      leave()
    }
  }, 3000)
  watch.unref?.()

  const reap = (id: number, c: Call): void => {
    if (c.exited && c.open === 0) live.delete(id)
  }

  process.on('message', (raw: unknown) => {
    const req = raw as Request
    if (req.t === 'kill') {
      const c = live.get(req.id)
      if (c) killTree(c.proc)
      return
    }
    if (req.t === 'detach') {
      const c = live.get(req.id)
      if (c) c.dropped[req.ch] = true
      return
    }
    if (req.t === 'input') {
      const c = live.get(req.id)
      if (!c?.stdin) return
      if (req.d) c.stdin.write(B64.decode(req.d))
      if (req.end) {
        c.stdin.end()
        c.stdin = null
      }
      return
    }
    try {
      /*
       * `windowsHide`：Windows 上 runner 没有控制台，不带该选项时 shell 每次启动都另开一个可见的控制台窗口。
       * 它只影响 shell 自身，命令再启动的程序收到的启动参数不变，图形应用照常显示。
       */
      const proc = Bun.spawn(req.argv, {
        stdin: req.input ? 'pipe' : 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        windowsHide: true,
        ...(req.cwd ? { cwd: req.cwd } : {}),
        ...(req.env ? { env: req.env } : {}),
        ...(req.detached ? { detached: true } : {}),
      } as Bun.SpawnOptions.OptionsObject<'pipe' | 'ignore', 'pipe', 'pipe'>)
      /*
       * **与 runner 的生命周期解耦。** 不调用 unref 时，runner 退出时 Bun 会一并结束它启动的
       * 子进程，而这些正是命令留下的服务，用户需要它们继续运行。
       * runner 退出时终止哪些命令只由 `leave` 决定，不由 Bun 的子进程回收决定。
       */
      proc.unref()
      const call: Call = {
        proc,
        stdin: req.input ? sinkInput(proc.stdin as Bun.FileSink) : null,
        dropped: { out: false, err: false },
        exited: false,
        open: 2,
      }
      live.set(req.id, call)
      reply({ t: 'pid', id: req.id, pid: proc.pid })
      for (const ch of ['out', 'err'] as const) {
        void relay(
          ch === 'out' ? proc.stdout : proc.stderr,
          (d) => {
            if (!call.dropped[ch]) reply({ t: ch, id: req.id, d })
          },
          () => {
            call.open -= 1
            if (!call.dropped[ch]) reply({ t: 'eof', id: req.id, ch })
            reap(req.id, call)
          },
        )
      }
      void proc.exited.then((code) => {
        call.exited = true
        reply({ t: 'exit', id: req.id, code })
        reap(req.id, call)
      })
    } catch (e) {
      reply({ t: 'fail', id: req.id, message: e instanceof Error ? e.message : String(e) })
    }
  })
}

/** 持续转发一条流直到结束。`end` 在真正 EOF 时调用一次，这是「已无进程持有写端」的唯一信号。 */
async function relay(
  stream: ReadableStream<Uint8Array>,
  send: (d: string) => void,
  end: () => void,
): Promise<void> {
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value?.length) send(B64.encode(value))
    }
  } finally {
    end()
  }
}
