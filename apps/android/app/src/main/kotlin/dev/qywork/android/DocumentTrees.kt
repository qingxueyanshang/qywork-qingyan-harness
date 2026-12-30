package dev.qywork.android

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document as Columns
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.FileDescriptor
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.read
import kotlin.concurrent.write
import org.json.JSONArray
import org.json.JSONObject

/**
 * 用户经系统选择器授权的文件夹，直接读写其中的原文件。
 *
 * - 授权只保存在系统中，本应用不另存地址。每次操作按标识在有效的授权中查找，用户在系统设置中撤销后随即失效。
 * - 标识为授权地址的 SHA-256。地址含文件夹的位置，不交给页面与服务，不写入日志。
 * - 路径逐级按显示名称查找，不由文档标识推导：标识的格式由各文件提供方自行决定。
 * - 文件内容经 `transfers` 中的单个文件与服务交接，由服务创建目录并在使用后删除文件。
 */
class DocumentTrees(
    private val resolver: ContentResolver,
    private val transfers: File,
    private val temporary: File,
) {
    private class Entry(
        val uri: Uri,
        val name: String,
        val isDirectory: Boolean,
        val size: Long,
        val modified: Long,
        private val flags: Int,
    ) {
        fun supports(flag: Int) = flags and flag != 0

        fun toJson(): JSONObject = JSONObject()
            .put("name", name)
            .put("kind", if (isDirectory) "dir" else "file")
            .put("size", size)
            .put("mtimeMs", modified)
    }

    /** 核对原内容与写入之间不得插入另一次修改；读取整个文件期间不得改写。 */
    private val changes = ReentrantReadWriteLock()

    // ── 授权 ──

    /** 长期保存用户刚选择的文件夹的授权，返回标识与名称。不能写入时不保留授权。 */
    fun grant(tree: Uri): JSONObject = translate {
        if (!DocumentsContract.isTreeUri(tree)) throw TreeError("EINVAL", "所选位置不是文件夹")
        val id = idOf(tree)
        val known = granted(id) != null
        resolver.takePersistableUriPermission(tree, READ_WRITE)
        try {
            if (granted(id) == null) throw TreeError("EACCES", "系统未提供该文件夹的长期读写权限，请选择其他文件夹")
            val root = root(tree)
            if (!root.isDirectory || !root.supports(Columns.FLAG_DIR_SUPPORTS_CREATE)) {
                throw TreeError("EACCES", "该文件夹不允许写入，请选择其他文件夹")
            }
            JSONObject().put("id", id).put("name", root.name)
        } catch (error: Exception) {
            if (!known) resolver.releasePersistableUriPermission(tree, READ_WRITE)
            throw error
        }
    }

    private fun granted(id: String): Uri? = resolver.persistedUriPermissions
        .firstOrNull { it.isReadPermission && it.isWritePermission && idOf(it.uri) == id }?.uri

    /** 用户已在系统设置中撤销授权时，移除项目仍须成功。 */
    private fun release(id: String) {
        resolver.persistedUriPermissions.filter { idOf(it.uri) == id }.forEach {
            val modes = (if (it.isReadPermission) Intent.FLAG_GRANT_READ_URI_PERMISSION else 0) or
                if (it.isWritePermission) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0
            resolver.releasePersistableUriPermission(it.uri, modes)
        }
    }

    // ── 协议 ──

    /** 处理一个 `POST /tree` 请求，返回状态行与 JSON 正文。 */
    fun answer(body: ByteArray): Pair<String, String> = try {
        "200 OK" to translate { run(TreeRequest.parse(body)) }.toString()
    } catch (error: TreeError) {
        error.status to JSONObject().put("code", error.code).put("message", error.message).toString()
    }

    private fun run(request: TreeRequest): Any {
        if (request.op == "release") {
            release(request.id)
            return JSONObject()
        }
        val tree = granted(request.id) ?: throw TreeError("EACCES", REVOKED)
        when (request.op) {
            "stat" -> return existing(tree, request.path).toJson()
            "list" -> return JSONArray(
                children(tree, existing(tree, request.path)).filter { TreeRequest.addressable(it.name) }.map(Entry::toJson),
            )
            "read" -> changes.read { read(tree, request) }
            "write" -> changes.write { write(tree, request) }
            "mkdir" -> changes.write {
                val (parent, name) = vacancy(tree, request.path)
                create(tree, parent, Columns.MIME_TYPE_DIR, name)
            }
            "rename" -> changes.write { rename(tree, request.path, request.to) }
            "delete" -> changes.write {
                val target = existing(tree, request.path)
                if (!target.supports(Columns.FLAG_SUPPORTS_DELETE)) throw TreeError("EACCES", "该位置不允许删除")
                if (!DocumentsContract.deleteDocument(resolver, target.uri)) throw TreeError("EIO", "删除失败")
            }
        }
        return JSONObject()
    }

    /** 系统与文件提供方以多种受检与非受检异常表示失败，统一转换为约定的错误码。 */
    private fun <T> translate(action: () -> T): T = try {
        action()
    } catch (error: TreeError) {
        throw error
    } catch (_: SecurityException) {
        throw TreeError("EACCES", REVOKED)
    } catch (error: Exception) {
        // 异常的说明中可能含有原文件的位置，只记录类型。
        Log.w(Host.TAG, "文件夹操作失败：${error.javaClass.simpleName}")
        val full = generateSequence<Throwable>(error) { it.cause }
            .any { it is ErrnoException && it.errno == OsConstants.ENOSPC }
        throw when {
            full -> TreeError("EIO", NO_SPACE)
            error is FileNotFoundException -> TreeError("EIO", "无法打开原文件，文件可能已移动或不允许访问")
            else -> TreeError("EIO", "无法访问原文件夹")
        }
    }

    // ── 查找 ──

    /** 目标不存在时返回 `null`。 */
    private fun query(tree: Uri, uri: Uri): List<Entry>? {
        val cursor = resolver.query(uri, COLUMNS, null, null, null) ?: return null
        return cursor.use {
            // 网络文件提供方先返回部分内容，按完整内容处理会把已有文件当作不存在。
            if (it.extras.getBoolean(DocumentsContract.EXTRA_LOADING)) {
                throw TreeError("EIO", "文件夹内容仍在加载，请稍后重试")
            }
            val (id, name, mime) = COLUMNS.map(it::getColumnIndexOrThrow)
            val (size, modified, flags) = COLUMNS.drop(3).map(it::getColumnIndexOrThrow)
            buildList {
                while (it.moveToNext()) {
                    val isDirectory = it.getString(mime) == Columns.MIME_TYPE_DIR
                    add(
                        Entry(
                            uri = DocumentsContract.buildDocumentUriUsingTree(tree, it.getString(id)),
                            name = it.getString(name) ?: "",
                            isDirectory = isDirectory,
                            size = if (isDirectory) 0 else it.getLong(size),
                            modified = it.getLong(modified),
                            flags = it.getInt(flags),
                        ),
                    )
                }
            }
        }
    }

    private fun root(tree: Uri): Entry {
        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        return query(tree, uri)?.firstOrNull() ?: throw TreeError("ENOENT", "原文件夹不存在，或所在的存储已移除")
    }

    private fun children(tree: Uri, directory: Entry): List<Entry> {
        if (!directory.isDirectory) throw TreeError("ENOTDIR", "目标不是文件夹")
        val id = DocumentsContract.getDocumentId(directory.uri)
        return query(tree, DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)) ?: throw missing()
    }

    private fun child(tree: Uri, directory: Entry, name: String): Entry? {
        val matches = children(tree, directory).filter { it.name == name }
        if (matches.size > 1) throw TreeError("EINVAL", "文件夹中有多个同名条目，无法确定目标")
        return matches.firstOrNull()
    }

    private fun existing(tree: Uri, path: List<String>): Entry =
        path.fold(root(tree)) { directory, name -> child(tree, directory, name) ?: throw missing() }

    /** 新条目的上级文件夹与名称。上级不存在或名称已占用时失败。 */
    private fun vacancy(tree: Uri, path: List<String>): Pair<Entry, String> {
        val parent = existing(tree, path.dropLast(1))
        if (child(tree, parent, path.last()) != null) throw occupied()
        return parent to path.last()
    }

    // ── 内容 ──

    private fun read(tree: Uri, request: TreeRequest) {
        val source = existing(tree, request.path)
        if (source.isDirectory) throw TreeError("EISDIR", "目标是文件夹")
        val flags = OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL
        transfer(request.file, flags) { output ->
            try {
                opened(source, "r") { input ->
                    val stream = FileInputStream(input)
                    var rest = request.offset
                    while (rest > 0) rest -= stream.skip(rest).takeIf { it > 0 } ?: break
                    copy(input, output, limit = request.length)
                }
            } catch (error: Exception) {
                File(transfers, request.file).delete()
                throw error
            }
        }
    }

    private fun write(tree: Uri, request: TreeRequest) = transfer(request.file, OsConstants.O_RDONLY) { source ->
        if (!OsConstants.S_ISREG(Os.fstat(source).st_mode)) throw TreeError("EINVAL", "交接文件不可用")
        if (request.expected != null) {
            val target = existing(tree, request.path)
            if (target.isDirectory) throw TreeError("EISDIR", "目标是文件夹")
            replace(target, source, request.expected)
        } else {
            val (parent, name) = vacancy(tree, request.path)
            // 首个点号之后不是扩展名：按扩展名给出 `.json` 的类型时，系统会新建 `.json.json`。
            val target = create(tree, parent, FileNames.mimeOf(name.drop(1), null), name)
            try {
                opened(target, "w") { output ->
                    copy(source, output)
                    if (OsConstants.S_ISREG(Os.fstat(output).st_mode)) Os.fsync(output)
                }
            } catch (error: Exception) {
                // 只删除本次新建的文件，不留下不完整的内容。
                runCatching { DocumentsContract.deleteDocument(resolver, target.uri) }
                throw error
            }
        }
    }

    /**
     * 在原文件上改写，保留文件本身及其在系统中的登记。核对与写入使用同一个描述符，期间原文件被替换时不会写到另一个文件。
     *
     * 系统授权的文件夹不提供原子替换。写入失败时以改写前的内容恢复；该内容只存在于已解除链接的临时文件中，随描述符关闭而释放。
     */
    private fun replace(target: Entry, source: FileDescriptor, expected: String) {
        if (!target.supports(Columns.FLAG_SUPPORTS_WRITE)) throw TreeError("EACCES", "原文件是只读的")
        val file = File.createTempFile("tree", null, temporary)
        val backup = Os.open(file.path, OsConstants.O_RDWR or OsConstants.O_CLOEXEC, 0)
        file.delete()
        try {
            opened(target, "rw") { output ->
                if (!OsConstants.S_ISREG(Os.fstat(output).st_mode)) throw TreeError("EIO", "该位置不支持改写文件")
                val digest = MessageDigest.getInstance("SHA-256")
                copy(output, backup, digest)
                if (UpdateDownload.hex(digest.digest()) != expected) {
                    throw TreeError("ESTALE", "原文件已被修改，请重新读取后再保存")
                }
                val volume = Os.fstatvfs(output)
                if (volume.f_bavail * volume.f_frsize < Os.fstat(source).st_size) throw TreeError("EIO", NO_SPACE)
                try {
                    overwrite(output, source)
                } catch (error: Exception) {
                    if (runCatching { overwrite(output, backup) }.isFailure) {
                        throw TreeError("EIO", "写入中断，原文件内容可能不完整")
                    }
                    throw error
                }
            }
        } finally {
            Os.close(backup)
        }
    }

    /** 先写入再截断：较短的内容一次写完，进程被终止时原文件不会停留在清空的状态。 */
    private fun overwrite(target: FileDescriptor, source: FileDescriptor) {
        Os.lseek(source, 0, OsConstants.SEEK_SET)
        Os.lseek(target, 0, OsConstants.SEEK_SET)
        Os.ftruncate(target, copy(source, target))
        Os.fsync(target)
    }

    private fun copy(
        source: FileDescriptor,
        target: FileDescriptor,
        digest: MessageDigest? = null,
        limit: Long = Long.MAX_VALUE,
    ): Long {
        val input = FileInputStream(source)
        val output = FileOutputStream(target)
        val buffer = ByteArray(BUFFER_BYTES)
        var copied = 0L
        while (copied < limit) {
            val count = input.read(buffer, 0, minOf(buffer.size.toLong(), limit - copied).toInt())
            if (count < 0) break
            digest?.update(buffer, 0, count)
            output.write(buffer, 0, count)
            copied += count
        }
        return copied
    }

    private fun opened(entry: Entry, mode: String, use: (FileDescriptor) -> Unit) {
        val opened = resolver.openFileDescriptor(entry.uri, mode) ?: throw IOException("文件提供方没有响应")
        opened.use { use(it.fileDescriptor) }
    }

    /** 打开交接文件。失败不使用 `ENOENT`：调用方会将其理解为原文件不存在。 */
    private fun transfer(name: String, flags: Int, use: (FileDescriptor) -> Unit) {
        val opened = try {
            if (!OsConstants.S_ISDIR(Os.lstat(transfers.path).st_mode)) throw TreeError("EINVAL", "交接目录不可用")
            Os.open(
                File(transfers, name).path,
                flags or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC,
                OsConstants.S_IRUSR or OsConstants.S_IWUSR,
            )
        } catch (_: ErrnoException) {
            throw TreeError("EINVAL", "交接文件不可用")
        }
        try {
            use(opened)
        } finally {
            Os.close(opened)
        }
    }

    // ── 名称 ──

    /**
     * 独占新建。文件提供方遇到重名（含仅大小写不同）时改用其他名称新建，遇到不支持的字符时替换字符，
     * 因此以实际名称判定，不符时删除刚新建的条目。
     */
    private fun create(tree: Uri, parent: Entry, mime: String, name: String): Entry {
        if (!parent.supports(Columns.FLAG_DIR_SUPPORTS_CREATE)) throw TreeError("EACCES", "该文件夹不允许新建内容")
        val uri = DocumentsContract.createDocument(resolver, parent.uri, mime, name)
            ?: throw TreeError("EIO", "无法在原文件夹中新建")
        val created = query(tree, uri)?.firstOrNull()
        if (created?.name == name) return created
        DocumentsContract.deleteDocument(resolver, uri)
        throw refused(tree, parent, name)
    }

    /** 改名与移动是两次操作。先做不与现有条目冲突的一次，后一次失败时撤回前一次。 */
    private fun rename(tree: Uri, from: List<String>, to: List<String>) {
        if (to.size > from.size && to.subList(0, from.size) == from) {
            throw TreeError("EINVAL", "不能将文件夹移入其自身")
        }
        val origin = existing(tree, from.dropLast(1))
        val source = child(tree, origin, from.last()) ?: throw missing()
        if (from == to) return
        val (parent, name) = vacancy(tree, to)
        if (parent.uri == origin.uri) {
            relabel(tree, origin, source, name)
        } else if (source.name == name) {
            move(tree, source, origin, parent)
        } else if (child(tree, origin, name) == null) {
            val renamed = relabel(tree, origin, source, name)
            undoing({ relabel(tree, origin, renamed, source.name) }) { move(tree, renamed, origin, parent) }
        } else {
            if (child(tree, parent, source.name) != null) {
                throw TreeError("EEXIST", "两个文件夹中都有同名条目，请先改名再移动")
            }
            val moved = move(tree, source, origin, parent)
            undoing({ move(tree, moved, parent, origin) }) { relabel(tree, parent, moved, name) }
        }
    }

    private fun undoing(undo: () -> Unit, action: () -> Unit) = try {
        action()
    } catch (error: Exception) {
        if (runCatching(undo).isFailure) throw TreeError("EIO", "移动未完成，条目可能已改名")
        throw error
    }

    private fun move(tree: Uri, source: Entry, from: Entry, to: Entry): Entry {
        if (!source.supports(Columns.FLAG_SUPPORTS_MOVE)) throw TreeError("EACCES", "该位置不允许移动")
        val uri = DocumentsContract.moveDocument(resolver, source.uri, from.uri, to.uri)
            ?: throw TreeError("EIO", "移动失败")
        return query(tree, uri)?.firstOrNull() ?: throw TreeError("EIO", "移动失败")
    }

    private fun relabel(tree: Uri, parent: Entry, source: Entry, name: String): Entry {
        fun attempt(entry: Entry, to: String): Entry {
            if (!entry.supports(Columns.FLAG_SUPPORTS_RENAME)) throw TreeError("EACCES", "该位置不允许改名")
            val uri = DocumentsContract.renameDocument(resolver, entry.uri, to) ?: throw TreeError("EIO", "改名失败")
            return query(tree, uri)?.firstOrNull() ?: throw TreeError("EIO", "改名失败")
        }
        var renamed = attempt(source, name)
        // 只改大小写时，文件提供方将原条目当作重名而改用其他名称；此时原名称已空出，再改一次即为目标名称。
        if (renamed.name != name && source.name.equals(name, ignoreCase = true)) renamed = attempt(renamed, name)
        if (renamed.name == name) return renamed
        attempt(renamed, source.name)
        throw refused(tree, parent, name)
    }

    /** 文件提供方没有采用请求的名称的原因。 */
    private fun refused(tree: Uri, parent: Entry, name: String): TreeError =
        if (children(tree, parent).any { it.name.equals(name, ignoreCase = true) }) {
            occupied()
        } else {
            TreeError("EINVAL", "该位置不支持这个名称")
        }

    private fun missing() = TreeError("ENOENT", "文件或文件夹不存在")

    private fun occupied() = TreeError("EEXIST", "已有同名的文件或文件夹")

    companion object {
        private const val READ_WRITE =
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        private const val REVOKED = "文件夹的授权已失效，请重新选择该文件夹"
        private const val NO_SPACE = "存储空间不足"
        private const val BUFFER_BYTES = 128 * 1024
        private val COLUMNS = arrayOf(
            Columns.COLUMN_DOCUMENT_ID,
            Columns.COLUMN_DISPLAY_NAME,
            Columns.COLUMN_MIME_TYPE,
            Columns.COLUMN_SIZE,
            Columns.COLUMN_LAST_MODIFIED,
            Columns.COLUMN_FLAGS,
        )

        fun idOf(tree: Uri): String =
            UpdateDownload.hex(MessageDigest.getInstance("SHA-256").digest(tree.toString().toByteArray()))
    }
}
