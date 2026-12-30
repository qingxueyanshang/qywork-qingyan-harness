package dev.qywork.android

import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** 覆盖 UpdateManifest、PackageIdentity、UpdatePlan 与 UpdateDownload。 */
class UpdateLogicTest {
    @get:Rule val folder = TemporaryFolder()

    private val origin = "https://qywork.io"
    private val abi = "arm64-v8a"

    private fun manifest(edit: JSONObject.(entry: JSONObject) -> Unit = {}): String {
        val entry = JSONObject()
            .put("url", "$origin/download/v1.2.3/qywork-1.2.3-android-$abi.apk")
            .put("sha256", "a".repeat(64))
            .put("bytes", 10)
        return JSONObject().put("version", "1.2.3").put("versionCode", 1_002_003).put("notes", "说明")
            .put("packages", JSONObject().put(abi, entry))
            .apply { edit(entry) }
            .toString()
    }

    private fun reject(text: String) {
        assertThrows(text, IOException::class.java) { UpdateManifest.parse(text, origin, abi) }
    }

    @Test
    fun manifestReadsTheAgreedFormat() {
        val release = UpdateManifest.parse(manifest(), origin, abi)
        assertEquals("1.2.3" to 1_002_003L, release.version to release.versionCode)
        assertEquals(10L, release.bytes)
        assertEquals("说明", release.notes)
    }

    @Test
    fun manifestRejectsAnyDeviation() {
        reject("[]")
        reject("<html>")
        reject(manifest { put("version", "1.2") })
        reject(manifest { put("version", "1.2.3-beta") })
        for (code in listOf(0, -1, 2_100_000_001)) reject(manifest { put("versionCode", code) })
        reject(manifest { put("versionCode", "1002003") })
        reject(manifest().replace("1002003", "1002003.5"))
        reject(manifest().replace("1002003", "1002003.0"))
        reject(manifest { it.put("bytes", 10.5) })
        reject(manifest().replace("\"bytes\":10", "\"bytes\":18446744073709551626"))
        reject(manifest { remove("notes") })
        reject(manifest { put("packages", JSONObject()) })
        reject(manifest { it.put("sha256", "A".repeat(64)) })
        reject(manifest { it.put("sha256", "../x") })
        reject(manifest { it.put("bytes", 0) })
        reject(manifest { it.put("bytes", Long.MAX_VALUE) })
    }

    @Test
    fun productAndInstallationSequencesAreIndependent() {
        val installed = PackageIdentity("app", 4038, "0.4.35", setOf("cert"), setOf(abi))
        val release = UpdateManifest.parse(manifest { put("versionCode", 100001) }, origin, abi)
        assertEquals(100001L, release.versionCode)
        assertTrue(release.upgrades(installed))
        assertTrue(release.copy(version = "0.4.1000").upgrades(installed))
        assertTrue(!release.copy(version = "0.4.9").upgrades(installed))
        assertTrue(!release.copy(versionCode = 4038).upgrades(installed))
        assertTrue(!release.copy(version = "0.4.35").upgrades(installed))
        assertTrue(release.copy(version = "0.4.35", channel = "preview").upgrades(installed))
        for (version in listOf("9".repeat(30) + ".0.0", "01.0.0", "1.0")) {
            assertNull(UpdateManifest.product(version))
        }
    }

    @Test
    fun manifestRejectsOtherSources() {
        val file = "qywork-1.2.3-android-$abi.apk"
        for (url in listOf(
            "http://qywork.io/download/v1.2.3/$file",
            "https://example.com/download/v1.2.3/$file",
            "https://qywork.io@example.com/download/v1.2.3/$file",
            "https://qywork.io/download/v1.2.2/$file",
            "https://qywork.io/download/v1.2.3/qywork-1.2.3-android-x86_64.apk",
            "https://qywork.io/download/v1.2.3/$file?x=1",
        )) reject(manifest { it.put("url", url) })
    }

    @Test
    fun packageMustUpgradeTheInstalledApp() {
        val installed = PackageIdentity("app", 1_002_002, "1.2.2", setOf("cert"), setOf(abi))
        val release = UpdateManifest.parse(manifest(), origin, abi)
        val good = installed.copy(versionCode = 1_002_003, versionName = "1.2.3")
        good.requireUpgrade(release, installed)
        val rejected = mapOf(
            good.copy(name = "other") to "包名",
            good.copy(signers = setOf("other")) to "签名",
            good.copy(signers = emptySet()) to "签名",
            good.copy(signers = setOf("cert", "other")) to "签名",
            good.copy(versionCode = 1_002_004) to "版本与清单",
            good.copy(versionName = "1.2.4") to "版本与清单",
            good.copy(abis = setOf("x86_64")) to "架构",
            good.copy(abis = emptySet()) to "架构",
        )
        for ((identity, reason) in rejected) {
            val error = assertThrows(IOException::class.java) { identity.requireUpgrade(release, installed) }
            assertTrue(error.message, error.message!!.contains(reason))
        }
        for (current in listOf(1_002_003L, 1_002_004L)) {
            assertThrows(IOException::class.java) {
                good.requireUpgrade(release, installed.copy(versionCode = current))
            }
        }
    }

    @Test
    fun numberedBuildsAreBoundToTheInstallationAndChannel() {
        val installed = PackageIdentity("app", 100, "1.2.3", setOf("certificate"), setOf(abi), "preview")
        val apk = installed.copy(versionCode = 101)
        val text = manifest {
            put("build", 101).put("versionCode", 101).put("kind", "patch").put("channel", "preview")
            it.put("url", "$origin/download/updates/preview/android/101/qywork-1.2.3-android-$abi.apk")
        }
        val release = UpdateManifest.parse(text, origin, abi, "preview")
        apk.requireUpgrade(release, installed)
        for (invalid in listOf(
            text.replace("preview", "stable"), text.replace("patch", "web"),
            text.replace("101/", "102/"), text.replace("101", "0"), text.replace("101", "1.5"),
            text.replace("101", "2100000001"), text.replace("101", "\"101\""), manifest(),
        )) assertThrows(IOException::class.java) { UpdateManifest.parse(invalid, origin, abi, "preview") }
        reject(text)
        val original = UpdateManifest.parse(manifest(), origin, abi, "stable")
        val stable = installed.copy(channel = "stable")
        val official = stable.copy(versionCode = original.versionCode)
        official.requireUpgrade(original, stable.copy(versionName = "1.2.2"))
        assertThrows(IOException::class.java) { official.requireUpgrade(original, stable) }
        assertThrows(IOException::class.java) {
            official.requireUpgrade(original, stable.copy(versionName = "1.2.2", versionCode = original.versionCode + 1))
        }
        assertThrows(IOException::class.java) { apk.copy(channel = "stable").requireUpgrade(release, installed) }
        for (other in listOf(installed.copy(versionName = "1.2.4"), apk, apk.copy(versionCode = 102))) {
            assertThrows(IOException::class.java) { apk.requireUpgrade(release, other) }
        }
        val current = UpdateSnapshot("1.2.3", 100, "preview")
        val patch = current.candidate(release)
        assertEquals("patch", patch.kind)
        assertEquals(101L, patch.build)
        assertEquals("release", current.candidate(release.copy(version = "1.3.0")).kind)
        assertEquals(current, patch.candidate(null))
    }

    @Test
    fun planFollowsPreferences() {
        val hour = 60 * 60 * 1000L
        val now = 100 * hour
        val both = UpdatePreferences(autoCheck = true, autoDownload = true)
        val fresh = UpdateSnapshot("1.0.0")
        assertEquals("check", UpdatePlan.next(both, fresh, false, now))
        assertNull(UpdatePlan.next(both.copy(autoCheck = false), fresh, false, now))
        val latest = fresh.copy(stage = "latest", checkedAt = now - 5 * hour)
        assertNull(UpdatePlan.next(both, latest, false, now))
        assertEquals("check", UpdatePlan.next(both, latest, false, now + hour))
        val failed = latest.copy(stage = "error", checkedAt = now - hour / 10)
        assertNull(UpdatePlan.next(both, failed, false, now))
        assertEquals("check", UpdatePlan.next(both, failed, false, now + hour / 10))
        val available = latest.copy(stage = "available")
        assertEquals("download", UpdatePlan.next(both, available, false, now))
        assertNull(UpdatePlan.next(both, available, true, now))
        assertNull(UpdatePlan.next(both.copy(autoDownload = false), available, false, now))
    }

    @Test
    fun preferencesRejectOtherTypes() {
        assertEquals(
            UpdatePreferences(autoCheck = true, autoDownload = false),
            UpdatePreferences.parse(JSONObject("""{"autoCheck":true,"autoDownload":false}""")),
        )
        assertNull(UpdatePreferences.parse(JSONObject("""{"autoCheck":"false","autoDownload":false}""")))
        assertNull(UpdatePreferences.parse(JSONObject("{}")))
    }

    /** 逐个连接应答的 HTTP 服务。`answer` 直接写出响应，返回后连接关闭。 */
    private inner class Server(private val answer: Socket.(index: Int, range: String?) -> Unit) {
        private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val ranges = CopyOnWriteArrayList<String>()
        val url = "http://127.0.0.1:${socket.localPort}/file"

        init {
            servers += this
            thread(isDaemon = true) {
                while (!socket.isClosed) {
                    val client = runCatching { socket.accept() }.getOrNull() ?: break
                    client.use {
                        val lines = generateSequence(it.getInputStream().bufferedReader()::readLine)
                            .takeWhile(String::isNotEmpty).toList()
                        val range = lines.firstOrNull { line -> line.startsWith("Range: ") }?.removePrefix("Range: ")
                        ranges += range ?: ""
                        it.answer(ranges.size, range)
                        it.getOutputStream().flush()
                    }
                }
            }
        }

        fun close() = socket.close()
    }

    private val servers = mutableListOf<Server>()

    @After
    fun closeServers() = servers.forEach { it.close() }

    private fun Socket.reply(status: String, body: ByteArray, length: Int = body.size, header: String = "") {
        getOutputStream().write("HTTP/1.1 $status\r\nContent-Length: $length\r\n$header\r\n".toByteArray())
        getOutputStream().write(body)
    }

    private val content = ByteArray(300_000) { (it * 31 % 251).toByte() }

    private fun releaseAt(server: Server, bytes: Int = content.size, expected: ByteArray = content) = Release(
        "1.2.3",
        1_002_003,
        "",
        server.url,
        UpdateDownload.hex(MessageDigest.getInstance("SHA-256").digest(expected)),
        bytes.toLong(),
    )

    private val directory get() = File(folder.root, "updates")
    private val download get() = UpdateDownload(directory, "test", listOf(1, 1))
    private fun files() = directory.list()?.map { File(it).extension }.orEmpty()

    @Test
    fun downloadResumesAfterInterruption() = runBlocking {
        val half = content.size / 2
        val server = Server { index, _ ->
            if (index == 1) {
                reply("200 OK", content.copyOf(half), length = content.size)
            } else {
                val range = "Content-Range: bytes $half-${content.size - 1}/${content.size}\r\n"
                reply("206 Partial Content", content.copyOfRange(half, content.size), header = range)
            }
        }
        val release = releaseAt(server)
        val progress = mutableListOf<Double>()
        val file = download.fetch(release) { progress += it }
        assertArrayEquals(content, file.readBytes())
        assertEquals(listOf("", "bytes=$half-"), server.ranges)
        assertEquals(progress.sorted(), progress)
        assertEquals(100.0, progress.last(), 0.0)
        assertEquals(file, download.stored(release))
    }

    @Test
    fun downloadRestartsWhenRangesAreIgnored() = runBlocking {
        val server = Server { index, _ ->
            reply("200 OK", if (index == 1) content.copyOf(1000) else content, length = content.size)
        }
        assertArrayEquals(content, download.fetch(releaseAt(server)) {}.readBytes())
        assertEquals(listOf("", "bytes=1000-"), server.ranges)
    }

    @Test
    fun downloadRestartsWhenTheRangeDiffers() = runBlocking {
        val server = Server { index, _ ->
            when (index) {
                1 -> reply("200 OK", content.copyOf(1000), length = content.size)
                2 -> reply("206 Partial Content", content.copyOf(5), header = "Content-Range: bytes 0-4/5\r\n")
                else -> reply("200 OK", content)
            }
        }
        assertArrayEquals(content, download.fetch(releaseAt(server)) {}.readBytes())
        assertEquals(listOf("", "bytes=1000-", ""), server.ranges)
    }

    private fun refused(server: Server, release: Release = releaseAt(server)): String {
        val error = assertThrows(IOException::class.java) { runBlocking { download.fetch(release) {} } }
        assertNull(download.stored(release))
        return error.message!!
    }

    @Test
    fun downloadRejectsOtherContent() {
        val changed = content.copyOf().also { it[7]++ }
        val server = Server { _, _ -> reply("200 OK", changed) }
        assertTrue(refused(server).contains("内容与清单不符"))
        assertEquals(emptyList<String>(), files())
    }

    @Test
    fun downloadRejectsOtherLengthWithoutRetry() {
        val server = Server { _, _ -> reply("200 OK", content) }
        assertTrue(refused(server, releaseAt(server, bytes = content.size - 1)).contains("长度与清单不符"))
        assertEquals(1, server.ranges.size)
        // 不声明长度时按实际收到的字节判定。
        val chunked = Server { _, _ ->
            getOutputStream().write("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".toByteArray() + content)
        }
        assertTrue(refused(chunked, releaseAt(chunked, bytes = content.size - 1)).contains("长度与清单不符"))
        assertEquals(emptyList<String>(), files())
    }

    @Test
    fun downloadDoesNotFollowRedirects() {
        val target = Server { _, _ -> reply("200 OK", content) }
        val server = Server { _, _ -> reply("302 Found", ByteArray(0), header = "Location: ${target.url}\r\n") }
        assertTrue(refused(server).contains("302"))
        assertEquals(1 to 0, server.ranges.size to target.ranges.size)
    }

    @Test
    fun downloadGivesUpAfterRepeatedFailures() {
        val server = Server { _, _ -> reply("503 Service Unavailable", ByteArray(0)) }
        assertTrue(refused(server).contains("503"))
        assertEquals(3, server.ranges.size)
    }

    @Test
    fun storedPackageIsCheckedAgainAndOthersAreRemoved() = runBlocking {
        val server = Server { _, _ -> reply("200 OK", content) }
        val release = releaseAt(server)
        val file = download.fetch(release) {}
        File(directory, "other.apk").writeText("x")
        File(directory, "other.part").writeText("x")
        download.retain(release)
        assertEquals(listOf(file.name), directory.list()?.toList())
        file.writeBytes(content.copyOf().also { it[0]++ })
        assertNull(download.stored(release))
        assertEquals(emptyList<String>(), files())
    }

    @Test
    fun manifestTextIsBounded() {
        val server = Server { _, _ -> reply("200 OK", ByteArray(UpdateManifest.MAX_CHARS.toInt() + 1)) }
        assertThrows(IOException::class.java) { runBlocking { download.manifest(server.url) } }
        val missing = Server { _, _ -> reply("404 Not Found", ByteArray(0)) }
        assertNull(runBlocking { download.manifest(missing.url) })
        val forbidden = Server { _, _ -> reply("403 Forbidden", ByteArray(0)) }
        val error = assertThrows(IOException::class.java) { runBlocking { download.manifest(forbidden.url) } }
        assertTrue(error.message!!.contains("403"))
    }
}
