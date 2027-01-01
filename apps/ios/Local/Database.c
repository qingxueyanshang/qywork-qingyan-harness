#include "Storage.h"
#include <sqlite3.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

// 每个账号只能有一个上下文持有两库，避免重开时回收仍在执行的任务。
typedef struct { sqlite3 *handles[2]; int lock; } Storage;

static void dispose(Storage *storage) {
    if (!storage) return;
    for (int i = 0; i < 2; ++i) {
        if (storage->handles[i]) sqlite3_close_v2(storage->handles[i]);
        storage->handles[i] = NULL;
    }
    if (storage->lock >= 0) close(storage->lock);
    storage->lock = -1;
}

static void destroy(JSObjectRef object) {
    Storage *storage = JSObjectGetPrivate(object);
    dispose(storage);
    free(storage);
}

static JSValueRef failure(JSContextRef ctx, JSValueRef *error, const char *message) {
    JSStringRef str = JSStringCreateWithUTF8CString(message);
    JSValueRef value = JSValueMakeString(ctx, str);
    *error = JSObjectMakeError(ctx, 1, &value, NULL);
    JSStringRelease(str);
    return JSValueMakeUndefined(ctx);
}

static void set(JSContextRef ctx, JSObjectRef obj, const char *key, JSValueRef value) {
    JSStringRef name = JSStringCreateWithUTF8CString(key);
    JSObjectSetProperty(ctx, obj, name, value, kJSPropertyAttributeNone, NULL);
    JSStringRelease(name);
}

// 每个 UTF-16 码元至多需要三个 UTF-8 字节，代理对共四字节，另留一个终止字节。
static char *copyUTF8(JSStringRef text, size_t *size) {
    size_t length = JSStringGetLength(text);
    if (length > (SIZE_MAX - 1) / 3) return NULL;
    size_t capacity = 3 * length + 1;
    char *bytes = malloc(capacity);
    if (!bytes) return NULL;
    size_t count = JSStringGetUTF8CString(text, bytes, capacity);
    if (!count) { free(bytes); return NULL; }
    if (size) *size = count - 1;
    return bytes;
}

static int bindValue(JSContextRef ctx, sqlite3_stmt *stmt, int i, JSValueRef value) {
    switch (JSValueGetType(ctx, value)) {
        case kJSTypeNull: return sqlite3_bind_null(stmt, i);
        case kJSTypeBoolean: return sqlite3_bind_int(stmt, i, JSValueToBoolean(ctx, value));
        case kJSTypeNumber: {
            double n = JSValueToNumber(ctx, value, NULL);
            if (n >= -9007199254740991.0 && n <= 9007199254740991.0 && (sqlite3_int64)n == n)
                return sqlite3_bind_int64(stmt, i, (sqlite3_int64)n);
            return sqlite3_bind_double(stmt, i, n);
        }
        case kJSTypeString: {
            JSStringRef text = JSValueToStringCopy(ctx, value, NULL);
            // UTF-16 绑定会把正文首字符 U+FEFF 当成字节序标记丢弃；UTF-8 显式长度也能保留嵌入的 NUL。
            size_t size;
            char *bytes = copyUTF8(text, &size);
            JSStringRelease(text);
            if (!bytes) return SQLITE_NOMEM;
            return sqlite3_bind_text64(stmt, i, bytes, size, free, SQLITE_UTF8);
        }
        case kJSTypeObject: {
            if (JSValueGetTypedArrayType(ctx, value, NULL) != kJSTypedArrayTypeUint8Array) return SQLITE_MISMATCH;
            JSObjectRef array = JSValueToObject(ctx, value, NULL);
            size_t length = JSObjectGetTypedArrayByteLength(ctx, array, NULL);
            if (!length) return sqlite3_bind_zeroblob(stmt, i, 0);
            size_t offset = JSObjectGetTypedArrayByteOffset(ctx, array, NULL);
            JSObjectRef buffer = JSObjectGetTypedArrayBuffer(ctx, array, NULL);
            const uint8_t *base = JSObjectGetArrayBufferBytesPtr(ctx, buffer, NULL);
            return base ? sqlite3_bind_blob64(stmt, i, base + offset, length, SQLITE_TRANSIENT) : SQLITE_MISMATCH;
        }
        default: return SQLITE_MISMATCH;
    }
}

// 保持 SQLite 原始 UTF-8；转为 SQLite UTF-16 会把 U+FFFE 等字符替换掉。
static JSStringRef readText(const char *data, size_t size) {
    if (!data) return NULL;
    if (!memchr(data, 0, size)) return JSStringCreateWithUTF8CString(data);
    JSChar *units = malloc(size * sizeof(*units));
    if (!units) return NULL;
    size_t written = 0;
    for (const char *part = data; part < data + size;) {
        JSStringRef text = JSStringCreateWithUTF8CString(part);
        if (!text) { free(units); return NULL; }
        size_t length = JSStringGetLength(text);
        if (length) memcpy(units + written, JSStringGetCharactersPtr(text), length * sizeof(*units));
        written += length;
        JSStringRelease(text);
        part += strlen(part);
        if (part == data + size) break;
        units[written++] = 0;
        part++;
    }
    JSStringRef text = JSStringCreateWithCharacters(units, written);
    free(units);
    return text;
}

static JSValueRef column(JSContextRef ctx, sqlite3_stmt *stmt, int i, JSValueRef *error) {
    switch (sqlite3_column_type(stmt, i)) {
        case SQLITE_NULL: return JSValueMakeNull(ctx);
        case SQLITE_TEXT: {
            const char *data = (const char *)sqlite3_column_text(stmt, i);
            JSStringRef text = readText(data, sqlite3_column_bytes(stmt, i));
            if (!text) return failure(ctx, error, "读取数据库文本失败");
            JSValueRef result = JSValueMakeString(ctx, text);
            JSStringRelease(text);
            return result;
        }
        case SQLITE_BLOB: {
            int size = sqlite3_column_bytes(stmt, i);
            JSObjectRef result = JSObjectMakeTypedArray(ctx, kJSTypedArrayTypeUint8Array, size, error);
            if (size && result) {
                void *bytes = JSObjectGetTypedArrayBytesPtr(ctx, result, error);
                if (bytes) memcpy(bytes, sqlite3_column_blob(stmt, i), size);
            }
            return result;
        }
        default: return JSValueMakeNumber(ctx, sqlite3_column_double(stmt, i));
    }
}

// 模式：0 执行整批，1 单行，2 全部行，3 变更计数，4 关闭。SQL 只由打包的仓储模块提供。
static JSValueRef execute(JSContextRef ctx, JSObjectRef fn, JSObjectRef self, size_t n,
                          const JSValueRef args[], JSValueRef *error) {
    (void)fn;
    Storage *storage = JSObjectGetPrivate(self);
    if (!storage || n < 3) return failure(ctx, error, "无效的存储请求");
    double number = JSValueToNumber(ctx, args[0], NULL);
    if (number != 0 && number != 1) return failure(ctx, error, "无效的数据库");
    int index = (int)number;
    sqlite3 *db = storage->handles[index];
    double mode = JSValueToNumber(ctx, args[1], NULL);
    if (mode == 4) {
        if (db) sqlite3_close_v2(db);
        storage->handles[index] = NULL;
        return JSValueMakeUndefined(ctx);
    }
    if (!db) return failure(ctx, error, "数据库已关闭");
    JSStringRef sql = JSValueToStringCopy(ctx, args[2], error);
    if (!sql) return JSValueMakeUndefined(ctx);
    char *source = copyUTF8(sql, NULL);
    JSStringRelease(sql);
    if (!source) return failure(ctx, error, "内存不足");
    sqlite3_stmt *stmt = NULL;
    int rc = mode == 0 ? sqlite3_exec(db, source, NULL, NULL, NULL)
                       : sqlite3_prepare_v2(db, source, -1, &stmt, NULL);
    free(source);
    if (rc != SQLITE_OK) return failure(ctx, error, sqlite3_errmsg(db));
    if (mode == 0) return JSValueMakeUndefined(ctx);
    if (!stmt || (size_t)sqlite3_bind_parameter_count(stmt) != n - 3) {
        sqlite3_finalize(stmt);
        return failure(ctx, error, "SQL 参数数量不符");
    }
    for (size_t i = 3; i < n; ++i) {
        if (bindValue(ctx, stmt, (int)i - 2, args[i]) != SQLITE_OK) {
            sqlite3_finalize(stmt);
            return failure(ctx, error, "SQL 参数绑定失败");
        }
    }
    JSObjectRef rows = JSObjectMakeArray(ctx, 0, NULL, error);
    JSValueRef result = mode == 2 ? rows : JSValueMakeNull(ctx);
    unsigned count = 0;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        if (mode == 3 || (mode == 1 && count)) continue;
        JSObjectRef row = JSObjectMake(ctx, NULL, NULL);
        for (int i = 0; i < sqlite3_column_count(stmt); ++i) {
            JSValueRef value = column(ctx, stmt, i, error);
            if (!value || *error) { sqlite3_finalize(stmt); return JSValueMakeUndefined(ctx); }
            set(ctx, row, sqlite3_column_name(stmt, i), value);
        }
        if (mode == 1) result = row;
        else JSObjectSetPropertyAtIndex(ctx, rows, count, row, error);
        count++;
    }
    sqlite3_finalize(stmt);
    if (rc != SQLITE_DONE) return failure(ctx, error, sqlite3_errmsg(db));
    if (mode == 3) {
        JSObjectRef info = JSObjectMake(ctx, NULL, NULL);
        set(ctx, info, "changes", JSValueMakeNumber(ctx, sqlite3_changes(db)));
        set(ctx, info, "lastInsertRowid", JSValueMakeNumber(ctx, sqlite3_last_insert_rowid(db)));
        result = info;
    }
    return result;
}

static int authorize(void *state, int op, const char *a, const char *b, const char *c, const char *d) {
    (void)state; (void)b; (void)c; (void)d;
    if (op == SQLITE_ATTACH && (!a || *a)) return SQLITE_DENY;
    return SQLITE_OK;
}

int QYInstallStorage(JSGlobalContextRef ctx, const char *directory) {
    Storage *s = calloc(1, sizeof(*s));
    if (!s) return ENOMEM;
    s->lock = -1;
    // 系统容器路径可经过目录别名。账号目录本身和所有库文件仍拒绝链接。
    char path[PATH_MAX], physical[PATH_MAX];
    struct stat account, resolved;
    int status = EIO;
    if (lstat(directory, &account) || !S_ISDIR(account.st_mode) || !realpath(directory, physical) ||
        stat(physical, &resolved) || resolved.st_dev != account.st_dev || resolved.st_ino != account.st_ino) {
        status = EACCES;
        goto fail;
    }
    if (snprintf(path, sizeof(path), "%s/.lock", physical) >= (int)sizeof(path)) goto fail;
    s->lock = open(path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (s->lock < 0 || flock(s->lock, LOCK_EX | LOCK_NB)) { status = errno; goto fail; }
    for (int i = 0; i < 2; ++i) {
        const char *file = i ? "qywork_content.sqlite3" : "qywork.sqlite3";
        if (snprintf(path, sizeof(path), "%s/%s", physical, file) >= (int)sizeof(path)) goto fail;
        int flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOFOLLOW;
        if (sqlite3_open_v2(path, &s->handles[i], flags, NULL) != SQLITE_OK) goto fail;
        sqlite3 *db = s->handles[i];
        sqlite3_set_authorizer(db, authorize, NULL);
        sqlite3_busy_timeout(db, 5000);
        if (i && sqlite3_exec(db, "PRAGMA auto_vacuum=INCREMENTAL", NULL, NULL, NULL)) goto fail;
        if (sqlite3_exec(db, "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON", NULL, NULL, NULL)) goto fail;
    }
    JSClassDefinition type = kJSClassDefinitionEmpty;
    type.finalize = destroy;
    JSClassRef cls = JSClassCreate(&type);
    JSObjectRef obj = JSObjectMake(ctx, cls, s);
    JSClassRelease(cls);
    set(ctx, obj, "execute", JSObjectMakeFunctionWithCallback(ctx, NULL, execute));
    JSStringRef key = JSStringCreateWithUTF8CString("__qySQL");
    JSObjectSetProperty(ctx, JSContextGetGlobalObject(ctx), key, obj,
                        kJSPropertyAttributeReadOnly | kJSPropertyAttributeDontDelete, NULL);
    JSStringRelease(key);
    return 0;
fail:
    dispose(s);
    free(s);
    return status;
}

void QYCloseStorage(JSGlobalContextRef ctx) {
    JSStringRef key = JSStringCreateWithUTF8CString("__qySQL");
    JSValueRef obj = JSObjectGetProperty(ctx, JSContextGetGlobalObject(ctx), key, NULL);
    JSStringRelease(key);
    if (JSValueIsObject(ctx, obj)) dispose(JSObjectGetPrivate(JSValueToObject(ctx, obj, NULL)));
}
