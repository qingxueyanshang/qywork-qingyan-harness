/** 执行宿主能够提供的功能。实际可用性还取决于端口、配置及当前授权，不由操作端决定。 */
export interface DeviceFeatures {
  shell: boolean
  fullAccess: boolean
  extensions: boolean
  office: boolean
  desktop: boolean
  browser: boolean
  cli: boolean
  git: boolean
  pet: boolean
  mediaExport: boolean
  /** 广场浏览不要求安装插件或执行外部命令。 */
  square: boolean
}

export function deviceFeatures(platform: string): DeviceFeatures {
  const computer = platform !== 'android' && platform !== 'ios'
  return {
    shell: computer,
    fullAccess: computer,
    extensions: computer,
    office: computer,
    desktop: computer,
    browser: computer,
    cli: computer,
    git: computer,
    pet: computer,
    mediaExport: computer,
    square: true,
  }
}
