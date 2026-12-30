/** 应用进程所有者发布的更新快照。 */
export interface UpdateSnapshot {
  mode: 'installed' | 'source-desktop' | 'source-web' | 'manual'
  currentVersion: string
  /** 已安装的原生构建和界面修订号。源码更新仍以 Git 标签为准。 */
  currentBuild?: number
  channel?: 'preview' | 'stable'
  revision?: number
  /** 待安装的补丁或发行版本，仅由当前宿主提供。 */
  kind?: 'patch' | 'release' | 'web' | null
  build?: number | null
  availableRevision?: number | null
  stage:
    | 'idle'
    | 'checking'
    | 'latest'
    | 'available'
    | 'downloading'
    | 'ready'
    | 'waiting'
    | 'installing'
    | 'error'
  version: string | null
  notes: string
  progress: number | null
  checkedAt: number | null
  error: string | null
  retry: 'check' | 'download' | 'install'
}

export type UpdateAction = 'status' | 'check' | 'download' | 'install' | 'cancel'

export interface UpdatePreferences {
  autoCheck: boolean
  autoDownload: boolean
}
