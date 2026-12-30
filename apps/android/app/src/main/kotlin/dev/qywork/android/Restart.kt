package dev.qywork.android

/** 本机服务异常退出后的重启退避。取值与桌面外壳的 `restart.rs` 一致。 */
object Restart {
    private const val BASE_MS = 500L
    private const val MAX_MS = 15_000L
    private const val MAX_ATTEMPTS = 5
    private const val HEALTHY_RUN_MS = 60_000L

    /** 第 `attempt` 次重启前的等待时长。`null` 表示已达上限，不再重启。 */
    fun delayMs(attempt: Int): Long? =
        if (attempt >= MAX_ATTEMPTS) null else (BASE_MS shl attempt).coerceAtMost(MAX_MS)

    /** 进程运行 `ranMs` 后退出时，返回下一次重启的序号。 */
    fun nextAttempt(attempt: Int, ranMs: Long): Int = if (ranMs >= HEALTHY_RUN_MS) 0 else attempt + 1
}
