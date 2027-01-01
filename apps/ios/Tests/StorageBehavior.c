// 非 Xcode 专项：使用应用目标的 SQLite、JavaScriptCore 绑定和项目文件提交实现。
#include "../Local/Storage.h"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int stop(void *context) { return ++*(int *)context == 3; }

static void files(const char *path) {
    int root = open(path, O_RDONLY | O_DIRECTORY);
    assert(root >= 0);
    const uint8_t input[] = "abc";
    const char *version = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const char *name = "folder/source.txt";
    assert(QYWriteFile(root, name, input, 3, NULL, NULL, NULL) == 0);
    assert(QYWriteFile(root, name, input, 3, NULL, NULL, NULL) == EEXIST);
    assert(QYWriteFile(root, name, input, 2, "other", NULL, NULL) == ESTALE);
    assert(symlinkat("..", root, "link") == 0);
    assert(symlinkat(name, root, "alias") == 0);
    assert(linkat(root, name, root, "hard", 0) == 0);
    uint8_t *bytes = NULL;
    size_t size = 0;
    const char *invalid[] = {name, "hard", "alias", "link/lost", "../lost", "/abs", ".qy/key", "a\\b"};
    for (size_t i = 0; i < sizeof(invalid)/sizeof(*invalid); i++) {
        assert(QYReadFile(root, invalid[i], &bytes, &size, NULL, NULL) != 0);
        assert(QYWriteFile(root, invalid[i], input, 2, version, NULL, NULL) != 0);
    }
    assert(unlinkat(root, "hard", 0) == 0);
    int count = 0;
    const uint8_t big[131073] = {0};
    assert(QYWriteFile(root, name, big, sizeof(big), version, stop, &count) == ECANCELED);
    assert(QYReadFile(root, name, &bytes, &size, NULL, NULL) == 0 && size == 3 && !memcmp(bytes, input, size));
    free(bytes);
    assert(QYWriteFile(root, name, big, sizeof(big), version, NULL, NULL) == 0);
    count = 0;
    assert(QYReadFile(root, name, &bytes, &size, stop, &count) == ECANCELED);
    assert(QYReadFile(root, name, &bytes, &size, NULL, NULL) == 0 && size == sizeof(big));
    free(bytes);
    assert(QYEntryKind(root, "folder") == 2 && QYEntryKind(root, "alias") == 0);
    close(root);
}

// 系统目录可有别名，但账号和库文件不得通过链接重定向。
static void storagePaths(const char *base) {
    int root = open(base, O_RDONLY | O_DIRECTORY);
    assert(root >= 0);
    assert(mkdirat(root, "physical", 0700) == 0);
    assert(mkdirat(root, "physical/account", 0700) == 0);
    assert(symlinkat("physical", root, "container") == 0);
    assert(symlinkat("physical/account", root, "other") == 0);
    char path[4096];
    JSGlobalContextRef ctx = JSGlobalContextCreate(NULL);
    snprintf(path, sizeof(path), "%s/other", base);
    assert(QYInstallStorage(ctx, path) != 0);
    assert(faccessat(root, "physical/account/.lock", F_OK, 0) != 0 && errno == ENOENT);
    snprintf(path, sizeof(path), "%s/container/account", base);
    assert(QYInstallStorage(ctx, path) == 0);
    assert(faccessat(root, "physical/account/qywork.sqlite3", F_OK, 0) == 0);
    assert(faccessat(root, "physical/account/qywork_content.sqlite3", F_OK, 0) == 0);
    QYCloseStorage(ctx);
    JSGlobalContextRelease(ctx);
    assert(mkdirat(root, "isolated", 0700) == 0);
    assert(symlinkat("../physical/account/qywork.sqlite3", root, "isolated/qywork.sqlite3") == 0);
    ctx = JSGlobalContextCreate(NULL);
    snprintf(path, sizeof(path), "%s/isolated", base);
    assert(QYInstallStorage(ctx, path) != 0);
    JSGlobalContextRelease(ctx);
    close(root);
}

int main(int argc, char **argv) {
    assert(argc == 3);
    assert(mkdir(argv[1], 0700) == 0);
    files(argv[1]);
    storagePaths(argv[1]);
    FILE *script = fopen(argv[2], "rb");
    assert(script);
    fseek(script, 0, SEEK_END);
    long length = ftell(script);
    rewind(script);
    char *code = calloc(length + 1, 1);
    assert(code && fread(code, 1, length, script) == (size_t)length);
    fclose(script);
    JSStringRef source = JSStringCreateWithUTF8CString(code);
    free(code);
    for (int i = 0; i < 2; ++i) {
        JSGlobalContextRef ctx = JSGlobalContextCreate(NULL);
        assert(QYInstallStorage(ctx, argv[1]) == 0);
        JSGlobalContextRef other = JSGlobalContextCreate(NULL);
        assert(QYInstallStorage(other, argv[1]) != 0);
        JSGlobalContextRelease(other);
        JSValueRef error = NULL;
        JSEvaluateScript(ctx, source, NULL, NULL, 1, &error);
        if (error) {
            JSStringRef message = JSValueToStringCopy(ctx, error, NULL);
            char buf[2048];
            JSStringGetUTF8CString(message, buf, sizeof(buf));
            fprintf(stderr, "%s\n", buf);
            return 1;
        }
        QYCloseStorage(ctx);
        JSGlobalContextRelease(ctx);
    }
    JSStringRelease(source);
    puts("PASS: SQLite, JavaScriptCore, project files, cancellation, reopen");
    return 0;
}
