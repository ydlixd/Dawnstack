import { describe, expect, it } from 'vitest'
import { acceptanceRequirements, buildAcceptanceReworkInstruction, parseBotAcceptance } from '@main/services/bot-acceptance'

const PASS = `全部验收通过。
BOT_ACCEPTANCE_JSON: {"passed":true,"blockingIssues":[],"uiTested":true,"loginTested":true,"uiEvidence":["已实际登录管理员账号，勾选两个产品后提交，截图 artifacts/ui.png"],"checks":[{"name":"typecheck","command":"npm run typecheck","exitCode":0,"result":"通过"},{"name":"真实界面验收","kind":"ui","result":"通过","evidence":"artifacts/ui.png"}]}`

describe('Bot 全量验收协议', () => {
  it('解析评审末尾的 BOT_ACCEPTANCE_JSON，要求真实检查项、界面/登录证据齐备才通过', () => {
    const ok = parseBotAcceptance(PASS, { requiresUi: true, requiresLogin: true })
    expect(ok).toMatchObject({ passed: true, structured: true, uiTested: true, loginTested: true, blockingIssues: [] })
    expect(ok.checks).toHaveLength(2)
    expect(ok.uiEvidence[0]).toContain('已实际登录')

    const noUi = parseBotAcceptance(
      'BOT_ACCEPTANCE_JSON: {"passed":true,"blockingIssues":[],"checks":[{"name":"单测","exitCode":0}],"uiTested":false,"loginTested":true}',
      { requiresUi: true, requiresLogin: true }
    )
    expect(noUi.passed).toBe(false)
    expect(noUi.blockingIssues.join(' ')).toContain('uiTested')
    expect(noUi.blockingIssues.join(' ')).toContain('uiEvidence')

    const noLogin = parseBotAcceptance(
      'BOT_ACCEPTANCE_JSON: {"passed":true,"blockingIssues":[],"checks":[{"name":"界面","kind":"ui","result":"通过"}],"uiTested":true,"uiEvidence":["screenshots/home.png"],"loginTested":false}',
      { requiresUi: true, requiresLogin: true }
    )
    expect(noLogin.passed).toBe(false)
    expect(noLogin.blockingIssues.join(' ')).toContain('loginTested')
  })

  it('结构化结论缺失/无效、自相矛盾、检查失败或 passed=false 时绝不当作通过', () => {
    for (const output of ['', '看起来通过了', 'BOT_ACCEPTANCE_JSON: not-json', 'BOT_ACCEPTANCE_JSON: {"passed":true']) {
      const verdict = parseBotAcceptance(output)
      expect(verdict.passed, output).toBe(false)
      expect(verdict.structured).toBe(false)
      expect(verdict.blockingIssues.length).toBeGreaterThan(0)
    }
    const contradiction = parseBotAcceptance('BOT_ACCEPTANCE_JSON: {"passed":true,"blockingIssues":["界面多选无响应"],"checks":["测试通过"]}')
    expect(contradiction.passed).toBe(false)
    expect(contradiction.blockingIssues.join(' ')).toContain('自相矛盾')
    const badExit = parseBotAcceptance('BOT_ACCEPTANCE_JSON: {"passed":true,"blockingIssues":[],"checks":[{"name":"vitest","exitCode":1,"result":"1 failed"}]}')
    expect(badExit.passed).toBe(false)
    expect(badExit.blockingIssues.join(' ')).toContain('vitest')
    const failed = parseBotAcceptance('BOT_ACCEPTANCE_JSON: {"passed":false,"blockingIssues":["平台多选界面缺失","未实际登录验收"]}')
    expect(failed).toMatchObject({ passed: false, structured: true })
    expect(failed.blockingIssues).toEqual(['平台多选界面缺失', '未实际登录验收'])
  })

  it('界面/登录验收要求只对相关需求启用，纯后端任务不被强制 UI', () => {
    expect(acceptanceRequirements('修复后端发布接口的分页参数，并补充单测')).toEqual({ requiresUi: false, requiresLogin: false })
    const actual = '运营管理系统-发布版本节点：管理员可多选产品一起发布，全量安装包可指定多个操作系统。'
    expect(acceptanceRequirements(actual)).toEqual({ requiresUi: true, requiresLogin: true })
    const plan = { tasks: [{ name: '界面改造', agentKey: 'claude' as const, prompt: '修改 ReleasePage 复选框并验证', expectedResult: '界面可多选', requiresEdit: true }] }
    expect(acceptanceRequirements('按方案完成代码修改', plan)).toEqual({ requiresUi: true, requiresLogin: false })
    // 验收协议与证据字段保留，并要求重新登录/操作真实界面后再验收。
    const rework = buildAcceptanceReworkInstruction(actual, ['未登录实际界面验收', '平台多选未实现'])
    expect(rework).toContain('【独立验收未通过 · 必须继续修复并重新验收】')
    expect(rework).toContain('未登录实际界面验收')
    expect(rework).toContain('平台多选未实现')
    expect(rework).toContain('实际启动应用/服务')
    expect(rework).toContain('真实界面上操作')
  })

  it('结构化验收阻塞项转为可读中文，保留标题/详情/修复方向而不是把 JSON 原文塞进界面和返工提示', () => {
    const issue = {
      id: 'B1',
      title: '真实界面未验证',
      detail: '没有打开团队页检查隐藏后的可见结果',
      files: ['code/src/renderer/src/components/TeamPage.tsx'],
      evidence: '截图缺失',
      fix: '用隔离测试数据启动 Electron 并检查 DOM'
    }
    const verdict = parseBotAcceptance('BOT_ACCEPTANCE_JSON: ' + JSON.stringify({ passed: false, blockingIssues: [issue] }))
    expect(verdict.passed).toBe(false)
    expect(verdict.blockingIssues).toHaveLength(1)
    const readable = verdict.blockingIssues[0]
    expect(readable).toContain('[B1] 真实界面未验证')
    expect(readable).toContain('详情：没有打开团队页')
    expect(readable).toContain('修复方向：用隔离测试数据启动 Electron')
    expect(readable).not.toContain('{"id"')
    expect(buildAcceptanceReworkInstruction('原任务', verdict.blockingIssues)).toContain('[B1] 真实界面未验证')
  })
})
