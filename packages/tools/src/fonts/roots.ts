/**
 * 系统与当前用户的字体目录：服务端的字体接口（渲染器取得主机字体）与命令环境（`QYWORK_FONT_DIRS`，技能脚本查找字体文件）
 * 读取同一份清单。两处各写一份时，技能能找到的字体与渲染器能绘制的字体不一致。
 */

import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

/**
 * 当前用户的字体目录：安装到此处不需要管理员权限，且在 `fontRoots` 中，渲染器与技能脚本都能取得。
 * 安卓或 Windows 上缺少 `LOCALAPPDATA` 时无用户字体目录。
 */
export function userFontDir(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string | null {
  if (platform === 'win32') {
    return env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts') : null
  }
  if (platform === 'android') return null
  if (platform === 'darwin') return posix.join(home, 'Library', 'Fonts')
  return posix.join(home, '.local', 'share', 'fonts')
}

/** 系统与当前用户的字体目录。环境变量缺失时略去对应目录。 */
export function fontRoots(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string[] {
  const user = userFontDir(platform, env, home)
  if (platform === 'win32') {
    const roots: string[] = []
    const windir = env.WINDIR ?? env.SystemRoot
    if (windir) roots.push(win32.join(windir, 'Fonts'))
    if (user) roots.push(user)
    return roots
  }
  if (platform === 'android') return ['/system/fonts', '/product/fonts']
  if (platform === 'darwin') return ['/System/Library/Fonts', '/Library/Fonts', user as string]
  return ['/usr/share/fonts', '/usr/local/share/fonts', user as string, posix.join(home, '.fonts')]
}
