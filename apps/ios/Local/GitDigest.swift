import CryptoKit
import Foundation

/// Git 使用仓库指定的对象编号格式。SHA-1 只用于核对已有 Git 文件，不用于授权。
func gitDigest(_ input: [String: Any]) throws -> String {
    guard let bytes = input["bytes"] as? [UInt8], let width = input["width"] as? Int else {
        throw LocalFailure("invalid", "缺少 Git 对象字节或摘要长度")
    }
    switch width {
    case 20:
        return Insecure.SHA1.hash(data: Data(bytes)).map { String(format: "%02x", $0) }.joined()
    case 32:
        return localDigest(Data(bytes))
    default:
        throw LocalFailure("invalid", "Git 对象摘要长度无效")
    }
}
