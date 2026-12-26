/** 构建期常量：仅本地开发/本地安装构建为 true；正式发布构建固定为 false。 */
declare const __DAWNSTACK_LOCAL_RELEASE__: boolean
/** 仅显式设置 DAWNSTACK_LOCAL_BUILD=1 的本机构建为 true；正式发布/官方打包恒为 false。 */
declare const __DAWNSTACK_LOCAL_BUILD__: boolean
