import { basename, extname } from 'node:path'

export { pageOptions, regionOf } from './mobile-page-specs.ts'

/** 目录中每页的文件名：`<源文件名>-p<页码>.png`，xlsx 为 `<源文件名>-<工作表名>-<页码>.png`，局部图另加 `-region`。 */
export function pageFileName(source: string, key: string, region: boolean): string {
  const tag = /^\d+$/.test(key) ? `p${key}` : key.replace(/[\\/:*?"<>|\s]+/g, '-')
  return `${basename(source, extname(source))}-${tag}${region ? '-region' : ''}.png`
}
