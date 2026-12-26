import { describe, expect, it } from 'vitest'
import {
  buildLocalToolPrompt,
  DEFAULT_MAX_TOOL_ROUNDS,
  IMPLEMENTATION_EXECUTION_PROMPT,
  IMPLEMENTATION_MAX_TOOL_ROUNDS,
  IMPLEMENTATION_NUDGE_ROUNDS,
  implementationNudgeForRound,
  instructionRequiresCodeChange,
  isVerificationCommand,
  PROBLEM_SOLVING_PROMPT
} from '@shared/agent-playbook'
import { CHINESE_RESPONSE_PROMPT, modePromptPrefix, modeSystemPrompt, RUN_MODES } from '@shared/modes'

describe('会话问题处理准则', () => {
  it('所有权限模式的系统提示都要求先定位根因、实际执行验证且不自动出补丁', () => {
    expect(PROBLEM_SOLVING_PROMPT).toContain('先定位根因')
    expect(PROBLEM_SOLVING_PROMPT).toContain('实际执行')
    expect(PROBLEM_SOLVING_PROMPT).toContain('不自动生成补丁包')
    expect(PROBLEM_SOLVING_PROMPT).toContain('优先使用用户已经给出的报错')
    expect(PROBLEM_SOLVING_PROMPT).toContain('不输出冗长计划')
    for (const mode of RUN_MODES) {
      expect(modeSystemPrompt(mode.key)).toContain(PROBLEM_SOLVING_PROMPT)
      expect(modePromptPrefix(mode.key)).toContain(PROBLEM_SOLVING_PROMPT)
    }
  })

  it('所有会话/智能体默认要求用简体中文思考与作答', () => {
    expect(CHINESE_RESPONSE_PROMPT).toContain('默认语言：简体中文')
    expect(CHINESE_RESPONSE_PROMPT).toContain('reasoning_content')
    expect(CHINESE_RESPONSE_PROMPT).toContain('思考摘要')
    for (const mode of RUN_MODES) {
      expect(modeSystemPrompt(mode.key)).toContain(CHINESE_RESPONSE_PROMPT)
      expect(modePromptPrefix(mode.key)).toContain(CHINESE_RESPONSE_PROMPT)
    }
  })

  it('完全权限明确告知模型可用 run_command 做编译、测试、打包、部署和重启服务', () => {
    const prompt = buildLocalToolPrompt('danger-full-access')
    for (const word of ['run_command', '编译', '测试', '打包', '部署', '重启服务', '不要回答“没有 shell 通道”']) {
      expect(prompt).toContain(word)
    }
    expect(buildLocalToolPrompt('read-only')).toContain('没有命令执行通道')
    expect(buildLocalToolPrompt('workspace-write')).toContain('没有可用的 run_command')
  })

  it('识别常见验证命令，但不把普通只读命令当成验证', () => {
    for (const command of ['npm test', 'npm run typecheck', 'npm run build', 'npx tsc --noEmit', 'mvn -q test', 'mvnw package', 'pnpm build', 'dotnet test', 'pytest -q', 'go test ./...', 'cargo check', 'node node_modules/typescript/lib/tsc.js --noEmit', 'node node_modules/vitest/vitest.mjs run']) {
      expect(isVerificationCommand(command), command).toBe(true)
    }
    for (const command of [
      'git status',
      'git diff --stat',
      'git diff -- code/tests/unit/release-multi.test.ts',
      'git log -- tests',
      'dir /b code\\tests',
      'type code\\vitest.config.ts',
      'findstr /s /i test src\\*.ts',
      'ls -la',
      'echo hello',
      'echo test ok'
    ]) {
      expect(isVerificationCommand(command), command).toBe(false)
    }
  })

  it('实现任务获得收敛优先的 96 轮工具预算和早期施工提醒，不再无限长跑', () => {
    expect(DEFAULT_MAX_TOOL_ROUNDS).toBe(48)
    expect(IMPLEMENTATION_MAX_TOOL_ROUNDS).toBe(96)
    expect(IMPLEMENTATION_MAX_TOOL_ROUNDS).toBeGreaterThan(DEFAULT_MAX_TOOL_ROUNDS)
    expect(IMPLEMENTATION_MAX_TOOL_ROUNDS).toBeLessThan(240)
    expect(IMPLEMENTATION_NUDGE_ROUNDS[0]).toBe(8)
    expect(IMPLEMENTATION_EXECUTION_PROMPT).toContain('write_file / replace_in_file')
    expect(IMPLEMENTATION_EXECUTION_PROMPT).toContain('run_command')
    expect(IMPLEMENTATION_EXECUTION_PROMPT).toContain('不是写研究报告')
    expect(implementationNudgeForRound(7)).toBeNull()
    expect(implementationNudgeForRound(8)).toContain('施工提醒')
    expect(implementationNudgeForRound(8)).toContain('write_file / replace_in_file')
    expect(implementationNudgeForRound(16)).toContain('再次提醒')
    expect(implementationNudgeForRound(28)).toContain('强制施工提醒')
    expect(implementationNudgeForRound(29)).toBeNull()
    expect(implementationNudgeForRound(180)).toContain('第 181 轮')
    expect(instructionRequiresCodeChange('实现发布版本多产品多选并验证')).toBe(true)
    expect(instructionRequiresCodeChange('仅分析当前代码的风险')).toBe(false)
  })
})
