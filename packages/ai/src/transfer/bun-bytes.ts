/** 桌面和安卓直接计量字符串，避免为完整的请求分配编码副本。 */
export const wyhash = Bun.hash.wyhash
export const utf8Length = Buffer.byteLength
