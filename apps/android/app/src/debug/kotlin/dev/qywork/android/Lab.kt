package dev.qywork.android

import android.content.Context
import android.content.Intent
import androidx.core.content.edit
import java.io.File
import org.json.JSONObject

/**
 * 测试包的联调入口，不进入正式包：
 *
 * - 启动参数 `--es cloud <来源>` 指定隔离的云端并保存，传入空值恢复缺省。
 * - 启动参数 `--es updates <来源>` 指定更新清单与安装包的来源，保存方式相同。未指定时测试包不检查更新：
 *   官网只有正式包，包名与测试包不同。
 * - 本机服务的端口与令牌写入 `files/lab/endpoint.json`，供测试脚本经 `run-as` 读取。
 */
object Lab {
    private const val CLOUD = "cloud"
    private const val UPDATES = "updates"

    fun applyIntent(context: Context, intent: Intent?) {
        for (key in listOf(CLOUD, UPDATES)) {
            val value = intent?.getStringExtra(key) ?: continue
            // 须先于本机服务启动时的读取落盘。
            preferences(context).edit(commit = true) {
                if (value.isEmpty()) remove(key) else putString(key, value)
            }
        }
    }

    fun cloudOrigin(context: Context): String? = preferences(context).getString(CLOUD, null)

    /** 携带内测凭据的联调请求不得发往启动参数指定的远程主机。 */
    fun updateOrigin(context: Context): String? = preferences(context).getString(UPDATES, null)?.also { origin ->
        if (BuildConfig.UPDATE_CHANNEL == "preview" && !origin.matches(Regex("""http://127\.0\.0\.1:[1-9]\d{0,4}"""))) {
            return null
        }
    }

    fun onReady(context: Context, endpoint: Endpoint) {
        val file = File(context.filesDir, "lab/endpoint.json")
        file.parentFile?.mkdirs()
        file.writeText(JSONObject().put("port", endpoint.port).put("token", endpoint.token).toString())
    }

    private fun preferences(context: Context) = context.getSharedPreferences("lab", Context.MODE_PRIVATE)
}
