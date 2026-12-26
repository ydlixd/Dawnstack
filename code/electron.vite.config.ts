import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig(() => {
  // 本地发布页面/节点默认不编入主客户端（公开快照保留可选服务实现，按需开启）。
  const localReleaseNode = false
  const define = {
    __DAWNSTACK_LOCAL_RELEASE__: JSON.stringify(localReleaseNode),
    // 仅用于显式标记本机未发布开发构建；安装包来源校验默认关闭，仅在部署者显式启用时执行。
    __DAWNSTACK_LOCAL_BUILD__: JSON.stringify(process.env.DAWNSTACK_LOCAL_BUILD === '1')
  }
  return {
    main: {
      define,
      plugins: [externalizeDepsPlugin()],
      build: {
        rollupOptions: {
          external: ['original-fs']
        }
      },
      resolve: {
        alias: {
          '@shared': resolve('src/shared'),
          '@main': resolve('src/main')
        }
      }
    },
    preload: {
      plugins: [externalizeDepsPlugin()],
      build: {
        rollupOptions: {
          // 主 preload + 微信转发助手窗口专用 preload（安全修复 M-02：按窗口收敛 IPC 白名单）
          input: {
            index: resolve('src/preload/index.ts'),
            'wechat-helper': resolve('src/preload/wechat-helper.ts')
          },
          output: {
            // 固定输出文件名，保证 wechat-share.service.ts 里的 preload 路径稳定。
            // 显式声明 format：sandbox: true 的 preload 必须为 CJS，且避免自定义 output
            // 覆盖掉 electron-vite 注入的默认模块格式，导致 preload 加载失败。
            format: 'cjs' as const,
            entryFileNames: '[name].js',
            // 加 hash 避免多入口场景下 chunk 与入口同名互相覆盖
            chunkFileNames: 'chunks/[name]-[hash].js'
          }
        }
      }
    },
    renderer: {
      define,
      root: 'src/renderer',
      resolve: {
        alias: {
          '@shared': resolve('src/shared')
        }
      },
      plugins: [react()],
      build: {
        rollupOptions: {
          input: resolve('src/renderer/index.html')
        }
      }
    }
  }
})
