/** 只验证导出文件的容器、分块交付与轨道，不用作编解码样本。 */
export function exportBytes(seconds = 2, audio = true) {
  function box(type: string, ...parts: Uint8Array[]) {
    const bytes = Buffer.concat([Buffer.alloc(8), ...parts])
    bytes.writeUInt32BE(bytes.length)
    bytes.write(type, 4)
    return bytes
  }
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16)
  const tkhd = Buffer.alloc(84)
  tkhd.writeUInt32BE(1 << 16, 40)
  tkhd.writeUInt32BE(640 << 16, 76)
  tkhd.writeUInt32BE(360 << 16, 80)
  const sound = box('trak', box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from('soun'))))
  return Buffer.concat([
    box('ftyp', Buffer.from('isom0000')),
    box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd)), ...(audio ? [sound] : [])),
    box('mdat', Buffer.alloc(64, 42)),
  ])
}
