#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif
import Foundation
import JavaScriptCore
import SQLite3

/// 只执行测试包内的固定脚本和 SQL，不接收网页或外部文件中的代码。
enum RuntimeProbe {
    enum Failure: Error { case javascript, sqlite(Int32) }

    static func scriptSum() throws -> Double {
        let program = """
        (() => {
          if (['require', 'process', 'fetch', 'XMLHttpRequest', 'webkit'].some(k => k in globalThis)) {
            throw new Error('unexpected host binding');
          }
          return [5, 8, 13].reduce((sum, n) => sum + n, 0);
        })()
        """
        guard let context = JSGlobalContextCreate(nil) else { throw Failure.javascript }
        defer { JSGlobalContextRelease(context) }
        guard let source = JSStringCreateWithUTF8CString(program) else { throw Failure.javascript }
        defer { JSStringRelease(source) }
        var exception: JSValueRef?
        guard let result = JSEvaluateScript(context, source, nil, nil, 1, &exception),
              exception == nil, JSValueIsNumber(context, result) else { throw Failure.javascript }
        return JSValueToNumber(context, result, nil)
    }

    static func persistedSum() throws -> Int32 {
        let files = try ProbeFiles()
        defer { withExtendedLifetime(files) {} }
        // 只解析测试临时目录，保留 SQLite 对最终文件的链接检查。
        guard let directory = realpath(files.directory.path, nil) else { throw Failure.sqlite(SQLITE_CANTOPEN) }
        defer { free(directory) }
        let path = String(cString: directory) + "/probe.sqlite"
        func openDatabase(_ flags: Int32) throws -> OpaquePointer {
            var handle: OpaquePointer?
            let code = sqlite3_open_v2(path, &handle, flags | SQLITE_OPEN_NOFOLLOW, nil)
            guard code == SQLITE_OK, let handle else {
                sqlite3_close(handle)
                throw Failure.sqlite(code)
            }
            return handle
        }

        let writer = try openDatabase(SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE)
        let sql = """
        BEGIN; CREATE TABLE sample (n INTEGER NOT NULL);
        INSERT INTO sample VALUES (5), (8), (13); COMMIT;
        BEGIN; INSERT INTO sample VALUES (99); ROLLBACK;
        """
        let code = sqlite3_exec(writer, sql, nil, nil, nil)
        let closed = sqlite3_close(writer)
        guard code == SQLITE_OK else { throw Failure.sqlite(code) }
        guard closed == SQLITE_OK else { throw Failure.sqlite(closed) }

        let reader = try openDatabase(SQLITE_OPEN_READONLY)
        defer { sqlite3_close(reader) }
        var statement: OpaquePointer?
        let prepared = sqlite3_prepare_v2(reader, "SELECT sum(n) FROM sample", -1, &statement, nil)
        guard prepared == SQLITE_OK, let statement else { throw Failure.sqlite(prepared) }
        defer { sqlite3_finalize(statement) }
        let result = sqlite3_step(statement)
        guard result == SQLITE_ROW else { throw Failure.sqlite(result) }
        return sqlite3_column_int(statement, 0)
    }
}
