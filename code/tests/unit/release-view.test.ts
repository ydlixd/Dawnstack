import { describe, expect, it } from 'vitest'
import type { ReleaseLogLine, ReleaseRecord, ReleaseRemoteRecord } from '@shared/types'
import { buildReleaseHistoryRows, buildReleaseLogView, releaseNotePreview } from '@shared/release-view'

function line(at: number, text: string, level: ReleaseLogLine['level'] = 'info'): ReleaseLogLine {
  return { at, level, text }
}

function record(partial: Partial<ReleaseRecord> = {}): ReleaseRecord {
  return {
    id: 'rel_1',
    version: '1.3.10',
    tag: 'v1.3.10',
    repoDir: 'D:\\repo',
    branch: 'main',
    commit: '86e8e24',
    targetRepo: 'ydlixd/Dawnstack',
    scope: 'both',
    status: 'running',
    stage: 'publish',
    progress: 80,
    message: '发布记录已创建，正在上传资产（9/9）',
    logs: [],
    startedAt: 1000,
    afterPush: true,
    releaseNotes: 'Dawnstack v1.3.10 发布说明\n\n更新内容\n- 优化执行过程展示\n- 会话列表支持收起',
    artifacts: [{ name: 'update.json', size: 2784 }],
    ...partial
  }
}

function remote(partial: Partial<ReleaseRemoteRecord> = {}): ReleaseRemoteRecord {
  return {
    tag: 'v1.3.9',
    version: '1.3.9',
    name: 'Dawnstack v1.3.9',
    publishedAt: '2026-12-21T06:54:46Z',
    url: 'https://github.com/ydlixd/Dawnstack/releases/tag/v1.3.9',
    notes: 'Dawnstack v1.3.9 发布说明\n\n更新内容\n- 全量品牌更新为 Dawnstack',
    prerelease: false,
    draft: false,
    assets: [{ name: 'Dawnstack-1.3.9-windows-x64.zip', size: 2011716948 }],
    durationMs: 641000,
    ...partial
  }
}

describe('发布版本 · 实时日志步骤视图', () => {
  const logs: ReleaseLogLine[] = [
    line(1, '开始发布 v1.3.10 · 全量安装包 + 增量更新包 · 仓库 D:\\repo'),
    line(2, '检查仓库：仓库检查通过，开始准备发布'),
    line(3, '准备版本：更新版本号 1.3.9 → 1.3.10'),
    line(4, '生成发布说明：写入发布说明 docs/release-notes/v1.3.10.txt'),
    line(5, '提交发布准备：提交版本号、发布说明与发布流水线配置'),
    line(6, '推送主分支与标签：推送 main 分支与发布标签'),
    line(7, 'CI 构建与打包：已推送标签 v1.3.10，发布服务正在构建'),
    line(8, '发布服务正在构建与打包，等待 v* 标签的 Release 出现…'),
    line(9, '仍在等待 CI 构建与发布资产（已等待约 5 分钟）'),
    line(10, '发布记录已创建，正在上传资产（0/0）'),
    line(11, '发布记录已创建，正在上传资产（9/9）'),
    line(12, '发布服务已完成全部资产，同步发布状态为成功')
  ]

  it('按后台阶段分组，未带前缀的构建与上传日志归到正确步骤，未开始步骤仍显示等待中', () => {
    const view = buildReleaseLogView(logs, { status: 'running', stage: 'publish', progress: 80 })
    expect(view.preamble).toHaveLength(1)
    expect(view.groups.map((g) => g.label)).toEqual([
      '检查仓库',
      '准备版本',
      '生成发布说明',
      '提交发布准备',
      '推送主分支与标签',
      'CI 构建与打包',
      '上传发布资产',
      '校验发布结果'
    ])
    expect(view.groups.map((g) => g.state)).toEqual(['done', 'done', 'done', 'done', 'done', 'done', 'active', 'pending'])
    expect(view.groups[5].lines.map((l) => l.text)).toEqual([
      'CI 构建与打包：已推送标签 v1.3.10，发布服务正在构建',
      '发布服务正在构建与打包，等待 v* 标签的 Release 出现…',
      '仍在等待 CI 构建与发布资产（已等待约 5 分钟）'
    ])
    expect(view.groups[6].lines.map((l) => l.text)).toEqual([
      '发布记录已创建，正在上传资产（0/0）',
      '发布记录已创建，正在上传资产（9/9）',
      '发布服务已完成全部资产，同步发布状态为成功'
    ])
    expect(view.groups[7].lines).toHaveLength(0)
  })

  it('暂停时当前步骤标为已暂停；完成后全部步骤为已完成', () => {
    const paused = buildReleaseLogView(logs, { status: 'paused', stage: 'publish', progress: 80 })
    expect(paused.groups[6].state).toBe('paused')
    const done = buildReleaseLogView(logs, { status: 'success', stage: 'done', progress: 100 })
    expect(done.groups.every((g) => g.state === 'done')).toBe(true)
  })

  it('资产校验与警告日志归入校验步骤，失败步骤不会被显示为已完成', () => {
    const failedLogs = [
      line(1, '开始发布 v1.3.10'),
      line(2, '检查仓库：仓库检查通过，开始准备发布'),
      line(3, '发布资产已上传，正在核对摘要'),
      line(4, '未检测到 macOS 发布资产（可能尚未配置 macOS runner）；按已上传平台校验通过', 'warn'),
      line(5, '发布资产 Dawnstack-1.3.10-windows-x64.zip 的 SHA-256 与 SHA256SUMS.txt 不一致', 'error')
    ]
    const view = buildReleaseLogView(failedLogs, { status: 'running', stage: 'verify', progress: 90 })
    expect(view.groups[6].state).toBe('done')
    expect(view.groups[7].state).toBe('active')
    expect(view.groups[7].lines.map((l) => l.level)).toEqual(['info', 'warn', 'error'])
    const failed = buildReleaseLogView(failedLogs, { status: 'error', stage: 'failed', progress: 90 })
    expect(failed.groups[7].state).toBe('failed')
    expect(failed.groups[6].state).toBe('done')
  })
})

describe('发布版本 · 发版记录合并与摘要', () => {
  it('本机新增版本与远端历史合并去重，本地运行状态优先且不会误报成功', () => {
    const rows = buildReleaseHistoryRows(
      [record({ startedAt: Date.parse('2026-12-21T11:58:52Z') })],
      [remote({ tag: 'v1.3.10', version: '1.3.10', publishedAt: '2026-12-21T12:04:35Z' }), remote()]
    )
    expect(rows.map((r) => r.tag)).toEqual(['v1.3.10', 'v1.3.9'])
    const latest = rows[0]
    expect(latest.status).toBe('running')
    expect(latest.local?.id).toBe('rel_1')
    expect(latest.remote?.tag).toBe('v1.3.10')
    expect(latest.notes).toContain('优化执行过程展示')
    expect(latest.assets).toEqual([{ name: 'update.json', size: 2784 }])
    expect(latest.durationMs).toBeUndefined()
    expect(rows[1].status).toBe('success')
    expect(rows[1].assets[0].name).toContain('Dawnstack-1.3.9')
  })

  it('总结耗时优先采用流水线记录；仅远端版本也能展示摘要、说明与资产', () => {
    const local = record({ status: 'success', finishedAt: 200000, artifacts: undefined })
    const rows = buildReleaseHistoryRows([local], [remote({ tag: 'v1.3.10', version: '1.3.10', durationMs: 612000 })])
    expect(rows).toHaveLength(1)
    expect(rows[0].durationMs).toBe(612000)
    expect(rows[0].assets[0].name).toContain('windows-x64.zip')
    expect(rows[0].scope).toBe('both')
    const remoteOnly = buildReleaseHistoryRows([], [remote()])[0]
    expect(remoteOnly.status).toBe('success')
    expect(remoteOnly.local).toBeUndefined()
    expect(remoteOnly.durationMs).toBe(641000)
  })

  it('发布说明摘要去除 Markdown 列表符号', () => {
    const notes = 'Dawnstack v1.3.9 发布说明\n\n更新内容\n- **全量品牌更新为 Dawnstack**\n- 其他改动'
    expect(releaseNotePreview(notes)).toBe('Dawnstack v1.3.9 发布说明 · 全量品牌更新为 Dawnstack')
  })

  it('空发布说明与纯标题说明都有稳定占位或摘要', () => {
    expect(releaseNotePreview('')).toBe('暂无发布说明')
    expect(releaseNotePreview('Dawnstack v1.3.10 发布说明')).toBe('Dawnstack v1.3.10 发布说明')
    expect(releaseNotePreview(`Dawnstack 说明\n- ${'很长的说明'.repeat(30)}`).length).toBeLessThanOrEqual(110)
  })
})
