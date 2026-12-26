#!/usr/bin/env node
// 测试用纯文本 CLI：输出若干普通文本行，用于验证探针脚本对纯文本降级模式的判定
process.stdin.resume()
process.stdin.on('end', () => {
  console.log('正在分析当前工作目录…')
  console.log('发现 3 个文件：README.md、package.json、src/')
  console.log('分析完成。')
})
