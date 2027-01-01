package dev.qywork.android.browser

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.system.Os
import android.system.OsConstants
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException

/** 只读、不可导出。保留已打开的文件描述符，原暂存路径删除或替换后不能指向其他文件。 */
class BrowserUploadProvider : ContentProvider() {
    internal class Grant(val upload: Upload, val uri: Uri, val descriptor: ParcelFileDescriptor) : AutoCloseable {
        override fun close() {
            synchronized(grants) {
                grants.remove(uri)
                descriptor.close()
            }
        }
    }

    companion object {
        private val grants = mutableMapOf<Uri, Grant>()
        private fun authority(context: Context) = "${context.packageName}.browser.upload"

        internal fun available(context: Context): Boolean {
            val info = context.packageManager.resolveContentProvider(authority(context), 0) ?: return false
            return !info.exported && !info.grantUriPermissions && info.packageName == context.packageName &&
                info.name == BrowserUploadProvider::class.java.name
        }

        internal fun retain(context: Context, batch: List<Upload>): List<Grant> {
            val pending = mutableListOf<Grant>()
            try {
                for (upload in batch) {
                    val uri = Uri.Builder().scheme("content").authority(authority(context))
                        .appendPath(identifier()).appendPath(upload.name).build()
                    val flags = OsConstants.O_RDONLY or OsConstants.O_NOFOLLOW or OsConstants.O_NONBLOCK
                    val fd = Os.open(upload.source.path, flags, 0)
                    try {
                        val stat = Os.fstat(fd)
                        require(OsConstants.S_ISREG(stat.st_mode) && stat.st_nlink == 1L && stat.st_size == upload.bytes)
                        pending.add(Grant(upload, uri, ParcelFileDescriptor.dup(fd)))
                    } finally {
                        Os.close(fd)
                    }
                }
                synchronized(grants) { pending.forEach { grants[it.uri] = it } }
                return pending
            } catch (error: Exception) {
                pending.forEach { it.close() }
                throw error
            }
        }
    }

    override fun onCreate() = true

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor = synchronized(grants) {
        if (mode != "r") throw FileNotFoundException()
        val grant = grants[uri] ?: throw FileNotFoundException()
        // 每次读取需要独立的文件偏移量，不能直接复用 dup 的读指针。
        ParcelFileDescriptor.open(File("/proc/self/fd/${grant.descriptor.fd}"), ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun getType(uri: Uri): String? {
        val entry = synchronized(grants) { grants[uri]?.upload } ?: return null
        val extension = entry.name.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream"
    }

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): MatrixCursor? {
        val entry = synchronized(grants) { grants[uri]?.upload } ?: return null
        val fields = mapOf(OpenableColumns.DISPLAY_NAME to entry.name, OpenableColumns.SIZE to entry.bytes)
        val columns = projection?.filter(fields::containsKey) ?: fields.keys.toList()
        return MatrixCursor(columns.toTypedArray()).apply { addRow(columns.map(fields::get)) }
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int =
        throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int =
        throw UnsupportedOperationException()
}
