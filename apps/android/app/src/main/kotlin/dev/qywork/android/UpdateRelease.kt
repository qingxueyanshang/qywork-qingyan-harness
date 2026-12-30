package dev.qywork.android

import java.io.IOException
import org.json.JSONException
import org.json.JSONObject

/** 官网清单中适用于本机架构的安装包。 */
data class Release(
    val version: String,
    val versionCode: Long,
    val notes: String,
    val url: String,
    val sha256: String,
    val bytes: Long,
    val channel: String? = null,
    val revision: Long? = null,
    val manifest: String? = null,
) {
    val extension get() = if (revision == null) "apk" else "zip"

    /** 安卓不允许倒退系统安装序号，产品版本也不能倒退。 */
    fun upgrades(installed: PackageIdentity): Boolean {
        val current = installed.versionName?.let(UpdateManifest::codeOf) ?: return false
        val target = UpdateManifest.codeOf(version) ?: return false
        return revision == null && versionCode > installed.versionCode &&
            (target > current || (target == current && channel != null))
    }

    fun sameArtifact(other: Release?): Boolean = other != null && version == other.version &&
        versionCode == other.versionCode && revision == other.revision && url == other.url &&
        bytes == other.bytes && sha256 == other.sha256
}

/** 官网的安卓更新清单。任何一项与约定不符时整份拒绝，不使用其中的部分内容。 */
object UpdateManifest {
    const val PATH = "/download/android/latest.json"
    const val MAX_CHARS = 256 * 1024L
    private const val MAX_PACKAGE_BYTES = 512L * 1024 * 1024
    const val MAX_VERSION_CODE = 2_100_000_000L

    fun root(origin: String, channel: String) = "$origin/download/updates/$channel/android"
    private val VERSION = Regex("""(0|[1-9]\d*)\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})""")
    private val SHA256 = Regex("[0-9a-f]{64}")

    /** 算法与取值范围和发行端 `scripts/apk.ts` 的 `versionCode` 相同。格式不符或超出范围时返回 `null`。 */
    fun codeOf(version: String): Long? {
        val (major, minor, patch) = VERSION.matchEntire(version)?.destructured ?: return null
        // 先限制主版本号再计算，过长的数字不会溢出。
        val high = major.toLongOrNull()?.takeIf { it <= MAX_VERSION_CODE / 1_000_000 } ?: return null
        return (high * 1_000_000 + minor.toLong() * 1_000 + patch.toLong()).takeIf { it in 1..MAX_VERSION_CODE }
    }

    /** 只接受整数写法。小数不取整，超出 `Long` 的数字不截断。 */
    fun integer(value: Any?): Long? = when (value) {
        is Int -> value.toLong()
        is Long -> value
        else -> null
    }

    fun json(text: String): JSONObject = try {
        JSONObject(text)
    } catch (_: JSONException) {
        invalid("不是 JSON 对象")
    }

    /** 正式通道允许原发行清单。标注过任一通道字段的清单不得按原发行处理。 */
    fun parse(text: String, origin: String, abi: String, channel: String? = null): Release {
        val data = json(text)
        val version = data.opt("version") as? String ?: invalid("缺少版本")
        val product = codeOf(version) ?: invalid("版本格式不符")
        if (data.has("revision") || (data.has("os") && data.opt("os") != "android")) invalid("更新目标不符")
        val numbered = listOf("channel", "kind", "build").any(data::has)
        val code = if (!numbered) {
            if (channel == "preview") invalid("更新通道不符")
            product
        } else {
            if (channel == null || data.opt("channel") != channel) invalid("更新通道不符")
            if (data.opt("kind") !in setOf("patch", "release")) invalid("更新类型不符")
            integer(data.opt("build"))?.takeIf { it in 1..MAX_VERSION_CODE } ?: invalid("构建号无效")
        }
        if (integer(data.opt("versionCode")) != code) invalid("版本号与版本不一致")
        val notes = data.opt("notes") as? String ?: invalid("缺少更新说明")
        val entry = data.optJSONObject("packages")?.optJSONObject(abi) ?: invalid("缺少 $abi 安装包")
        val feed = channel.takeIf { numbered }
        val base = if (feed == null) "$origin/download/v$version" else "${root(origin, feed)}/$code"
        if (entry.opt("url") != "$base/qywork-$version-android-$abi.apk") invalid("下载地址不符")
        val sha256 = (entry.opt("sha256") as? String)?.takeIf(SHA256::matches) ?: invalid("校验值格式不符")
        val bytes = integer(entry.opt("bytes"))?.takeIf { it in 1..MAX_PACKAGE_BYTES }
            ?: invalid("安装包长度不符")
        return Release(version, code, notes, entry.getString("url"), sha256, bytes, feed)
    }

    private fun invalid(reason: String): Nothing = throw IOException("更新清单无效：$reason")
}

/** 从安装包或已安装应用读取的身份。`signers` 为签名证书的 SHA-256。 */
data class PackageIdentity(
    val name: String,
    val versionCode: Long,
    val versionName: String?,
    val signers: Set<String>,
    val abis: Set<String>,
    val channel: String? = null,
) {
    /** 本身份作为 `release` 的安装包，能否覆盖 `installed`。不能时抛出原因。 */
    fun requireUpgrade(release: Release, installed: PackageIdentity) {
        val reason = when {
            name != installed.name -> "包名不符"
            signers.isEmpty() || signers != installed.signers -> "签名与当前安装的应用不同"
            (channel ?: "stable") != (release.channel ?: "stable") ||
                (installed.channel ?: "stable") != (release.channel ?: "stable") -> "更新通道不符"
            versionCode != release.versionCode || versionName != release.version -> "版本与清单不符"
            !release.upgrades(installed) -> "版本或构建号不符合升级条件"
            abis != installed.abis -> "架构与本机不符"
            else -> return
        }
        throw IOException("安装包校验未通过：$reason")
    }
}

/** 字段与 `packages/core/src/protocol/updates.ts` 的 `UpdateSnapshot` 一致。 */
data class UpdateSnapshot(
    val currentVersion: String,
    val currentBuild: Long = BuildConfig.VERSION_CODE.toLong(),
    val channel: String = BuildConfig.UPDATE_CHANNEL,
    val revision: Long = 0,
    val kind: String? = null,
    val build: Long? = null,
    val availableRevision: Long? = null,
    val stage: String = "idle",
    val version: String? = null,
    val notes: String = "",
    val progress: Double? = null,
    val checkedAt: Long? = null,
    val error: String? = null,
    val retry: String = "check",
) {
    fun candidate(release: Release?) = copy(
        version = release?.version,
        notes = release?.notes.orEmpty(),
        kind = when {
            release == null -> null
            release.revision != null -> "web"
            release.version == currentVersion -> "patch"
            else -> "release"
        },
        build = release?.takeIf { it.revision == null }?.versionCode,
        availableRevision = release?.revision,
    )

    fun toJson(mode: String): JSONObject = JSONObject()
        .put("mode", mode)
        .put("currentVersion", currentVersion)
        .put("currentBuild", currentBuild)
        .put("channel", channel)
        .put("revision", revision)
        .put("kind", kind ?: JSONObject.NULL)
        .put("build", build ?: JSONObject.NULL)
        .put("availableRevision", availableRevision ?: JSONObject.NULL)
        .put("stage", stage)
        .put("version", version ?: JSONObject.NULL)
        .put("notes", notes)
        .put("progress", progress ?: JSONObject.NULL)
        .put("checkedAt", checkedAt ?: JSONObject.NULL)
        .put("error", error ?: JSONObject.NULL)
        .put("retry", retry)
}

data class UpdatePreferences(val autoCheck: Boolean, val autoDownload: Boolean) {
    companion object {
        /** 取值不合法时返回 `null`，本轮不做自动操作。 */
        fun parse(json: JSONObject): UpdatePreferences? {
            val check = json.opt("autoCheck") as? Boolean ?: return null
            val download = json.opt("autoDownload") as? Boolean ?: return null
            return UpdatePreferences(check, download)
        }
    }
}

object UpdatePlan {
    private const val CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000L

    /** 手机启动时常没有网络，检查失败后不等待完整的间隔。 */
    private const val FAILED_CHECK_INTERVAL_MS = 10 * 60 * 1000L

    /** 应用在前台时的下一个自动操作，没有时为 `null`。`paused` 表示用户取消过下载。 */
    fun next(preferences: UpdatePreferences, snapshot: UpdateSnapshot, paused: Boolean, now: Long): String? {
        val failed = snapshot.stage == "error" && snapshot.retry == "check"
        val interval = if (failed) FAILED_CHECK_INTERVAL_MS else CHECK_INTERVAL_MS
        val due = snapshot.checkedAt == null || now - snapshot.checkedAt !in 0 until interval
        return when {
            preferences.autoCheck && due -> "check"
            preferences.autoDownload && !paused && snapshot.stage == "available" -> "download"
            else -> null
        }
    }
}
