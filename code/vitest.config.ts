import { resolve } from 'path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // 单元/集成测试覆盖本地开发构建的完整能力（发布版本服务与工作流节点）
  define: { __DAWNSTACK_LOCAL_RELEASE__: 'true', __DAWNSTACK_LOCAL_BUILD__: 'false' },
  resolve: {
    alias: {
      '@shared': resolve('src/shared'),
      '@main': resolve('src/main')
    }
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // 发布服务测试会真实执行 git 提交 / 推送并等待轮询，CI 较慢的 runner 上单条用例可能超过 5 秒，
    // 统一放宽测试超时，避免把正常的慢用例误判为失败导致发布流水线中断。
    testTimeout: 60_000,
    hookTimeout: 30_000
  }
})
