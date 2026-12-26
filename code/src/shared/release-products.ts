/**
 * 公开版内置的发布产品登记表。
 *
 * 不包含任何本机路径：repoDir 留空，由用户在发布界面显式选择源码目录，
 * 或由测试/调用方通过 productRegistry 注入。需要登记更多产品时，可在
 * ReleaseService 的 options.productRegistry 中显式传入。
 */
export interface ReleaseProductEntry {
  id: string
  name: string
  repoDir: string
  assetPrefix: string
  buildCommand: string
  /** builtin=按 Dawnstack 仓库约定在本服务内发布；native=调用该产品自己的发布工具。 */
  releaseDriver?: 'builtin' | 'native'
  /** native 发布命令模板，支持 {version}/{notesFile}/{timeoutSec} 占位符。 */
  releaseCommand?: string[]
  /** native 产品当前版本文件（相对仓库根）。 */
  versionFile?: string
  /** 登记表登记的固定版本号（versionSource=fixed 时可用作缺省版本）。 */
  version?: string
  /** 产物下载匹配正则，作为该产品资产校验的补充匹配源。 */
  downloadMatch: string[]
}

export const BUILTIN_RELEASE_PRODUCTS: ReleaseProductEntry[] = [
  {
    id: 'dawnstack',
    name: 'Dawnstack',
    repoDir: '',
    assetPrefix: 'Dawnstack',
    buildCommand: '',
    releaseDriver: 'builtin',
    releaseCommand: [],
    downloadMatch: ['^Dawnstack-']
  }
]
