#pragma once
#include <JavaScriptCore/JavaScript.h>
#include <stddef.h>
#include <stdint.h>

// 仅供独立的应用内脚本上下文使用。目录由已经核实账号的原生宿主指定。
int QYInstallStorage(JSGlobalContextRef context, const char *directory);
void QYCloseStorage(JSGlobalContextRef context);

typedef int (*QYCancelled)(void *context);
int QYReadFile(int root, const char *path, uint8_t **bytes, size_t *count,
               QYCancelled cancelled, void *context);
int QYWriteFile(int root, const char *path, const uint8_t *bytes, size_t count,
                const char *expected, QYCancelled cancelled, void *context);
int QYRemoveFile(int root, const char *path, const char *expected, QYCancelled cancelled, void *context);
int QYOpenFolder(int root, const char *path);
int QYEntryKind(int folder, const char *name);
