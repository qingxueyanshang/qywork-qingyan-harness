/** 执行宿主能够提供的功能。实际可用性还取决于端口、配置及当前授权，不由操作端决定。 */
export interface DeviceFeatures {
  shell: boolean
  fullAccess: boolean
  extensions: boolean
  mcpHttp: boolean
  mcpStdio: boolean
  /** 桌面程序与移动文档读写具有不同的配置和授权范围。 */
  office: boolean
  mobileOffice: boolean
  /** 本机随包解释器须先通过自检，不代表支持系统命令。 */
  mobilePython: boolean
  desktop: boolean
  browser: boolean
  cli: boolean
  git: boolean
  gitRead: boolean
  pet: boolean
  mediaExport: boolean
  /** 本机页面已通过时间线编解码探测，不包括绘图录制。 */
  timelineExport: boolean
  /** 广场浏览不要求安装插件或执行外部命令。 */
  square: boolean
}

export function deviceFeatures(platform: string): DeviceFeatures {
  const android = platform === 'android'
  const computer = !android && platform !== 'ios'
  return {
    shell: computer,
    fullAccess: computer,
    extensions: computer,
    mcpHttp: computer || android,
    mcpStdio: computer,
    office: computer,
    mobileOffice: android,
    mobilePython: false,
    desktop: computer,
    browser: computer,
    cli: computer,
    git: computer,
    gitRead: android,
    pet: computer,
    mediaExport: computer,
    timelineExport: false,
    square: true,
  }
}
