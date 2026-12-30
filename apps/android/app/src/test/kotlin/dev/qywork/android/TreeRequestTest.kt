package dev.qywork.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

/** 覆盖 TreeRequest 对字段的核对，以及 TreeError 的状态。 */
class TreeRequestTest {
    private val id = "0123456789abcdef".repeat(4)
    private val file = "0b1e5a52-3c1f-4b7e-9d1c-2f6a7b8c9d0e"

    private fun parse(op: String, path: Any?, vararg fields: Pair<String, Any?>): TreeRequest {
        val json = JSONObject().put("id", id).put("op", op).put("path", path)
        for ((key, value) in fields) json.put(key, value)
        return TreeRequest.parse(json.toString().toByteArray())
    }

    private fun refused(action: () -> Unit) =
        assertEquals("EINVAL", assertThrows(TreeError::class.java) { action() }.code)

    @Test
    fun pathsAreLiteralNames() {
        assertEquals(emptyList<String>(), parse("stat", "").path)
        assertEquals(listOf("文档", "a b", "%2e%2e", "...", ".env"), parse("list", "文档/a b/%2e%2e/.../.env").path)
        for (path in listOf("/", "/a", "a/", "a//b", ".", "a/./b", "..", "a/../b", "a\\b", "a\u0000", 1, JSONObject.NULL, null)) {
            refused { parse("stat", path) }
        }
    }

    @Test
    fun rootCannotBeChanged() {
        for (op in listOf("write", "mkdir", "rename", "delete")) refused { parse(op, "", "file" to file, "to" to "b") }
        refused { parse("rename", "a", "to" to "") }
        refused { parse("rename", "a") }
        refused { parse("rename", "a", "to" to "../b") }
        refused { parse("release", "a") }
        assertEquals(listOf("b", "c"), parse("rename", "a", "to" to "b/c").to)
    }

    @Test
    fun transferNamesAndHashesAreExact() {
        assertEquals(file, parse("read", "a", "file" to file).file)
        for (name in listOf("", "a", "../$file", file.uppercase(), "$file.txt", "$file\n", 1)) {
            refused { parse("read", "a", "file" to name) }
        }
        refused { parse("write", "a") }
        assertNull(parse("write", "a", "file" to file).expected)
        assertEquals(id, parse("write", "a", "file" to file, "expected" to id).expected)
        for (hash in listOf("", id.uppercase(), id.drop(1), JSONObject.NULL)) {
            refused { parse("write", "a", "file" to file, "expected" to hash) }
        }
    }

    @Test
    fun rangesAreWholeNumbers() {
        val all = parse("read", "a", "file" to file)
        assertEquals(0L to Long.MAX_VALUE, all.offset to all.length)
        val part = parse("read", "a", "file" to file, "offset" to 5_000_000_000, "length" to 0)
        assertEquals(5_000_000_000 to 0L, part.offset to part.length)
        for (value in listOf(-1, 1.5, "1")) refused { parse("read", "a", "file" to file, "offset" to value) }
    }

    @Test
    fun otherRequestsAreRefused() {
        refused { TreeRequest.parse("[]".toByteArray()) }
        refused { TreeRequest.parse(ByteArray(0)) }
        refused { parse("chmod", "a") }
        refused { parse("stat", "", "id" to id.uppercase()) }
        refused { parse("stat", "", "id" to "content://x") }
    }

    @Test
    fun statusFollowsTheCode() {
        assertEquals("404 Not Found", TreeError("ENOENT", "").status)
        assertEquals("409 Conflict", TreeError("ESTALE", "").status)
    }
}
