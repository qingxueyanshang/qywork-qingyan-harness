package dev.qywork.android

import dev.qywork.android.updates.WebBundle
import dev.qywork.android.updates.WebModule
import java.io.File
import java.io.IOException
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** 覆盖界面补丁验签、身份绑定、目录隔离、升级与启动复验。 */
class WebModuleTest {
    @get:Rule val folder = TemporaryFolder()
    private val keys = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
    private val publicKey = Base64.getEncoder().encodeToString(keys.public.encoded)
    private val directory get() = File(folder.root, "web")
    private fun module() = WebModule(directory, "preview", "1.0.1", 30, publicKey)

    private fun zip(vararg names: String): File {
        val file = folder.newFile()
        ZipOutputStream(file.outputStream()).use { out ->
            for (name in names) {
                out.putNextEntry(ZipEntry(name))
                out.write(name.toByteArray())
            }
        }
        return file
    }

    private fun manifest(file: File, revision: Int = 1): JSONObject {
        val hash = UpdateDownload.sha256(file)
        val payload = "QyWork-Web-1\npreview\nandroid\n1.0.1\n30\n$revision\n${file.length()}\n$hash\n"
        val signed = Signature.getInstance("SHA256withECDSA").run {
            initSign(keys.private)
            update(payload.toByteArray())
            sign()
        }
        return JSONObject().put("channel", "preview").put("os", "android").put("version", "1.0.1").put("build", 30)
            .put("revision", revision).put("bytes", file.length()).put("sha256", hash).put("notes", "界面补丁")
            .put("signature", Base64.getEncoder().encodeToString(signed))
    }

    @Test
    fun signatureBindsEveryPartOfTheTargetAndArchive() {
        val file = zip("index.html", "assets/ui.js")
        val web = module()
        val text = manifest(file).toString()
        val patch = web.parse(text, "https://example.com/feed")
        assertEquals("https://example.com/feed/web/1.0.1/30/1/web.zip", patch.url)
        assertFalse(patch.upgrades(PackageIdentity("test", 29, "1.0.0", emptySet(), emptySet())))
        val state = UpdateSnapshot("1.0.1", 30, "preview").candidate(patch)
        assertEquals("web", state.kind)
        assertEquals(1L, state.availableRevision)
        assertNull(state.build)
        for ((key, bad) in mapOf(
            "channel" to "stable", "os" to "linux", "version" to "1.0.2", "build" to 31, "revision" to 2,
            "bytes" to 50, "sha256" to "a".repeat(64), "signature" to "not-valid",
        )) assertThrows(IOException::class.java) { web.parse(JSONObject(text).put(key, bad).toString(), "") }
        assertThrows(IOException::class.java) { WebModule(directory, "preview", "1.0.1", 30, "").parse(text, "") }
        assertThrows(IOException::class.java) { web.parse(manifest(file, 0).toString(), "") }
    }

    @Test
    fun activationRequiresTheOriginalSignedArchiveAtEveryStart() {
        val file = zip("index.html", "assets/ui.js")
        val web = module()
        assertNull(web.start())
        val patch = web.parse(manifest(file).toString(), "")
        web.install(file, patch)
        assertEquals(0L, web.revision)
        val active = web.start()!!
        assertEquals(1L, web.revision)
        File(active, "assets/ui.js").writeText("changed")
        val afterRestart = module()
        assertEquals("assets/ui.js", File(afterRestart.start(), "assets/ui.js").readText())
        assertThrows(IOException::class.java) { afterRestart.install(file, patch) }
        val higher = afterRestart.parse(manifest(file, 2).toString(), "")
        assertThrows(IOException::class.java) { afterRestart.install(zip("index.html"), higher) }
        afterRestart.start()
        assertEquals(1L, afterRestart.revision)
        afterRestart.install(file, higher)
        afterRestart.start()
        assertEquals(2L, afterRestart.revision)
        assertThrows(IOException::class.java) { afterRestart.install(file, patch) }
        File(directory, "${patch.sha256}.zip").appendText("changed")
        assertThrows(IOException::class.java) { afterRestart.start() }
        assertEquals(0L, afterRestart.revision)
    }

    @Test
    fun unsafePathsDoNotReplaceTheSelectedModule() {
        val target = folder.newFolder("target")
        for (name in listOf("../escape", "assets/../../escape", "/index.html", "assets/a\\b", "assets/page.html", "index.js", "startup.html")) {
            assertThrows(IOException::class.java) { WebBundle.read(zip(name, "index.html"), target) }
        }
        assertThrows(IOException::class.java) { WebBundle.read(zip("assets/ui.js"), null) }
        assertFalse(File(folder.root, "escape").exists())
    }
}
