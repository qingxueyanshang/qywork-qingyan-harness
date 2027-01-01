package dev.qywork.android.browser

import java.io.ByteArrayInputStream
import java.nio.file.FileAlreadyExistsException
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** 覆盖 BrowserTransfer 的真实文件、整批读取、独占写入、失败清理和 BrowserScript 的双层 JSON。 */
class BrowserTransferTest {
    @get:Rule val folder = TemporaryFolder()
    private val id = identifier()
    private val content = ByteArray(153_683) { it.toByte() }
    private val transfer get() = BrowserTransfer(folder.root.canonicalFile)

    private fun item(name: String = "报表.csv", file: String = id): JSONObject = JSONObject()
        .put("name", name).put("id", file).put("bytes", content.size)

    @Test
    fun uploadUsesStagedBytesNotTheDisplayName() {
        val original = folder.newFile(id).apply { writeBytes(content) }
        val batch = transfer.uploads(JSONArray().put(item()), false)
        assertEquals("报表.csv", batch.single().name)
        assertEquals(original.canonicalFile, batch.single().source)
        assertArrayEquals(content, batch.single().source.readBytes())
        for (name in listOf("../a", "a/b", "a\\b", ".", "..", "\u0000", "")) {
            assertThrows(IllegalArgumentException::class.java) { transfer.uploads(JSONArray().put(item(name)), false) }
        }
        val failure = assertThrows(Refusal::class.java) { transfer.uploads(JSONArray().put(item(file = "../$id")), true) }
        assertEquals("invalid_argument", failure.kind)
    }

    @Test
    fun invalidSecondFileRejectsTheEntireSelection() {
        folder.newFile(id).writeBytes(content)
        val other = identifier()
        val batch = JSONArray().put(item()).put(item(file = other))
        assertThrows(IllegalArgumentException::class.java) { transfer.uploads(batch, true) }
        val staged = folder.newFile(other)
        assertThrows(IllegalArgumentException::class.java) { transfer.uploads(batch, true) }
        staged.writeBytes(content)
        assertThrows(IllegalArgumentException::class.java) { transfer.uploads(batch, false) }
        assertEquals(2, transfer.uploads(batch, true).size)
        val directory = folder.newFolder(identifier())
        assertThrows(IllegalArgumentException::class.java) {
            transfer.uploads(JSONArray().put(item(file = directory.name)), true)
        }
    }

    @Test
    fun downloadCreatesTheExactFileAndNeverReplacesOne() {
        transfer.checkDownload(id)
        val saved = transfer.save(id, content.inputStream(), content.size.toLong()) { true }
        assertEquals(id, saved.name)
        assertArrayEquals(content, saved.readBytes())
        assertThrows(Refusal::class.java) { transfer.checkDownload(id) }
        assertThrows(FileAlreadyExistsException::class.java) {
            transfer.save(id, byteArrayOf(1).inputStream(), 1L) { true }
        }
        assertArrayEquals(content, saved.readBytes())
    }

    @Test
    fun cancelledOrTruncatedStreamsAreNotDelivered() {
        val destination = folder.root.resolve(id)
        assertThrows(Refusal::class.java) { transfer.save(id, content.inputStream(), content.size + 1L) { true } }
        assertFalse(destination.exists())
        val source = ByteArrayInputStream(content)
        assertThrows(Refusal::class.java) { transfer.save(id, source, -1L) { source.available() > content.size / 2 } }
        assertFalse(destination.exists())
        assertThrows(Refusal::class.java) { transfer.save(id, source, -1L) { false } }
        assertFalse(destination.exists())
    }

    @Test
    fun onlyWebViewStringReceiptsAreAccepted() {
        val result = JSONObject().put("title", "第\"一\"行\n第二行").put("met", true)
        val value = BrowserScript.parse(JSONObject.quote(result.toString()))
        assertEquals(result.toString(), value.toString())
        assertThrows(Refusal::class.java) { BrowserScript.parse(result.toString()) }
        assertThrows(Refusal::class.java) { BrowserScript.parse("null") }
        assertThrows(Refusal::class.java) { BrowserScript.parse(null) }
    }
}
