/** 子进程只执行固定的 WASI 宿主代码。输入是长度前缀的源码与标准输入，不解释为宿主参数。 */
export const interpreter = `
import { readSync, writeSync, readFileSync } from 'node:fs'
import WASI from './wasi.js'
import { ConsoleStdout } from './fs_mem.js'

const buffer = new Uint8Array(8192)
let begin = 0, end = 0
function take(count) {
  if (count === 0) return buffer.subarray(0,0)
  if (begin === end) {
    begin = 0
    for (;;) {
      try { end = readSync(0,buffer); break }
      catch(e) {
        if(e.code !== 'EAGAIN') throw e
        Bun.sleepSync(5)
      }
    }
  }
  const result = buffer.subarray(begin,Math.min(end,begin+count))
  begin += result.length
  return result
}
function exact(length) {
  const bytes = new Uint8Array(length)
  for(let offset=0; offset < length;){
    const part=take(length-offset)
    if(!part.length) throw Error('Python 输入不完整')
    bytes.set(part,offset);offset+=part.length
  }
  return bytes
}
function output(fd){
  return new ConsoleStdout(data=>{
    for(let offset=0;offset<data.length;){
      try {offset+=writeSync(fd,data,offset,data.length-offset)}
      catch(e){if(e.code!=='EAGAIN')throw e;Bun.sleepSync(5)}
    }
  })
}
const length=new DataView(exact(4).buffer).getUint32(0)
const args=['python','-I','-B','-u']
if(length) args.push('-c',new TextDecoder('utf-8',{fatal:true}).decode(exact(length)))
else args.push('-i','-q')
const stdin=new ConsoleStdout(()=>{throw Error('标准输入不可写')})
stdin.fd_read=size=>({ret:0,data:take(size)})
// 不预打开目录，不传入宿主环境、网络或动态加载接口。
const wasi=new WASI(args,[],[stdin,output(1),output(2)],{debug:false})
const bytes=readFileSync('python.wasm')
const module=await WebAssembly.compile(bytes)
if(WebAssembly.Module.imports(module).some(i=>i.module!=='wasi_snapshot_preview1'||i.kind!=='function'))throw Error('解释器导入项无效')
const guest=await WebAssembly.instantiate(module,{wasi_snapshot_preview1:wasi.wasiImport})
process.exitCode=wasi.start(guest)
`
