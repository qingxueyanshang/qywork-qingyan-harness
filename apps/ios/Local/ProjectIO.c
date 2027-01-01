#include "Storage.h"
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#else
#include <openssl/sha.h>
#endif

// 逐级固定目录描述符。任何组件都不能借链接离开项目。
static int component(const char *name) {
    return *name && strcmp(name, ".") && strcmp(name, "..") && !strchr(name, '\\') &&
           !strchr(name, '/') && strcasecmp(name, ".qy") && strncasecmp(name, ".qy-stage-", 10);
}

static int descend(int root, const char *path, int create) {
    if (!*path || !strcmp(path, ".")) return openat(root, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (strlen(path) >= PATH_MAX) { errno = ENAMETOOLONG; return -1; }
    char copy[PATH_MAX];
    strcpy(copy, path);
    int parent = root;
    char *rest = copy, *name;
    if (create) {
        while ((name = strsep(&rest, "/"))) {
            if (!component(name)) { errno = EACCES; return -1; }
        }
        strcpy(copy, path);
        rest = copy;
    }
    while ((name = strsep(&rest, "/"))) {
        if (!component(name)) { errno = EACCES; goto fail; }
        if (create && mkdirat(parent, name, 0700) && errno != EEXIST) goto fail;
        int next = openat(parent, name, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
        if (next < 0) goto fail;
        if (parent != root) close(parent);
        parent = next;
    }
    return parent;
fail: {
    int code = errno;
    if (parent != root) close(parent);
    errno = code;
    return -1;
}}

int QYOpenFolder(int root, const char *path) { return descend(root, path, 0); }

int QYEntryKind(int folder, const char *name) {
    struct stat s;
    if (!component(name) || fstatat(folder, name, &s, AT_SYMLINK_NOFOLLOW)) return 0;
    if (S_ISDIR(s.st_mode)) return 2;
    return S_ISREG(s.st_mode) && s.st_nlink == 1 ? 1 : 0;
}

static int directory(int root, const char *path, const char **leaf, int create) {
    const char *slash = strrchr(path, '/');
    *leaf = slash ? slash + 1 : path;
    if (path[0] == '/' || !component(*leaf) || (slash && slash[-1] == '/')) { errno = EACCES; return -1; }
    if (!slash) return descend(root, "", 0);
    char parent[PATH_MAX];
    size_t size = (size_t)(slash - path);
    if (size >= sizeof(parent)) { errno = ENAMETOOLONG; return -1; }
    memcpy(parent, path, size);
    parent[size] = 0;
    return descend(root, parent, create);
}

static int readBytes(int parent, const char *name, uint8_t **bytes, size_t *count,
                     QYCancelled cancelled, void *context) {
    int fd = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return errno;
    struct stat s;
    int code = 0;
    if (fstat(fd, &s)) code = errno;
    else if (!S_ISREG(s.st_mode) || s.st_nlink != 1) code = EACCES;
    else if (s.st_size < 0 || (uint64_t)s.st_size > UINT32_MAX) code = EFBIG;
    if (code) { close(fd); return code; }
    size_t length = (size_t)s.st_size;
    uint8_t *data = malloc(length ? length : 1);
    if (!data) { close(fd); return ENOMEM; }
    size_t offset = 0;
    while (offset < length) {
        if (cancelled && cancelled(context)) { code = ECANCELED; break; }
        size_t part = length - offset;
        ssize_t n = read(fd, data + offset, part > 65536 ? 65536 : part);
        if (n <= 0) { code = n ? errno : ESTALE; break; }
        offset += n;
    }
    uint8_t tail;
    if (!code && read(fd, &tail, 1) != 0) code = ESTALE;
    if (!code && cancelled && cancelled(context)) code = ECANCELED;
    close(fd);
    if (code) { free(data); return code; }
    *bytes = data;
    *count = length;
    return 0;
}

int QYReadFile(int root, const char *path, uint8_t **bytes, size_t *count,
               QYCancelled cancelled, void *context) {
    const char *leaf;
    int parent = directory(root, path, &leaf, 0);
    if (parent < 0) return errno;
    int code = readBytes(parent, leaf, bytes, count, cancelled, context);
    close(parent);
    return code;
}

// 原生导入和脚本写入共用串行临界区。覆盖时在提交之前核对原始字节，不以修改时间代替。
static int checkVersion(int parent, const char *leaf, const char *expected,
                        QYCancelled cancelled, void *context) {
    size_t length;
    uint8_t *data;
    int code = readBytes(parent, leaf, &data, &length, cancelled, context);
    if (code) return code;
    unsigned char digest[32];
#ifdef __APPLE__
    CC_SHA256(data, (CC_LONG)length, digest);
#else
    SHA256(data, length, digest);
#endif
    free(data);
    char hex[65];
    for (int i = 0; i < 32; ++i) snprintf(hex + i * 2, 3, "%02x", digest[i]);
    return !strcmp(expected, hex) ? 0 : ESTALE;
}

int QYRemoveFile(int root, const char *path, const char *expected, QYCancelled cancelled, void *context) {
    if (!expected || strlen(expected) != 64) return ESTALE;
    const char *leaf;
    int parent = directory(root, path, &leaf, 0);
    if (parent < 0) return errno;
    int code = checkVersion(parent, leaf, expected, cancelled, context);
    if (!code && cancelled && cancelled(context)) code = ECANCELED;
    if (!code && unlinkat(parent, leaf, 0)) code = errno;
    if (!code && fsync(parent) && errno != EINVAL) code = EINPROGRESS;
    close(parent);
    return code;
}

int QYWriteFile(int root, const char *path, const uint8_t *bytes, size_t count,
                const char *expected, QYCancelled cancelled, void *context) {
    if (cancelled && cancelled(context)) return ECANCELED;
    const char *leaf;
    int parent = directory(root, path, &leaf, !expected);
    if (parent < 0) return errno;
    char stage[48];
    snprintf(stage, sizeof(stage), ".qy-stage-%08x%08x%08x", arc4random(), arc4random(), arc4random());
    int fd = openat(parent, stage, O_WRONLY | O_NOFOLLOW | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) { int code = errno; close(parent); return code; }
    int code = 0;
    size_t offset = 0;
    while (offset < count) {
        if (cancelled && cancelled(context)) { code = ECANCELED; break; }
        size_t part = count - offset;
        ssize_t n = write(fd, bytes + offset, part > 65536 ? 65536 : part);
        if (n <= 0) { code = n ? errno : EIO; break; }
        offset += n;
    }
    if (!code && fsync(fd)) code = errno;
    if (close(fd) && !code) code = errno;
    if (!code && expected) code = checkVersion(parent, leaf, expected, cancelled, context);
    if (!code && cancelled && cancelled(context)) code = ECANCELED;
    if (!code) {
        if (expected) {
            if (renameat(parent, stage, parent, leaf)) code = errno;
        } else {
#ifdef __APPLE__
            if (renameatx_np(parent, stage, parent, leaf, RENAME_EXCL)) code = errno;
#else
            if (linkat(parent, stage, parent, leaf, 0)) code = errno;
            else if (unlinkat(parent, stage, 0)) code = EINPROGRESS;
#endif
        }
    }
    if (code) unlinkat(parent, stage, 0);
    else if (fsync(parent) && errno != EINVAL) code = EINPROGRESS;
    close(parent);
    return code;
}
