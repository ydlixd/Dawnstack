import { describe, expect, it } from 'vitest'
import { extractSessionTitle } from '@shared/session-title'

describe('会话标题提炼', () => {
  it('去掉问候与请求客套，保留问题主体', () => {
    expect(extractSessionTitle('帮我分析一下当前工作区的代码结构')).toBe('分析一下当前工作区的代码结构')
    expect(extractSessionTitle('请帮我写一个登录页面，要求支持记住密码')).toBe('写一个登录页面，要求支持记住密码')
    expect(extractSessionTitle('你好！星河金融通常指哪家公司？')).toBe('星河金融通常指哪家公司')
    expect(extractSessionTitle('Hello, how to fix this bug?')).toBe('how to fix this bug')
  })

  it('纯问候保留原文；超长内容截断为 24 字以内', () => {
    expect(extractSessionTitle('你好')).toBe('你好')
    const long = '请帮我梳理一下这个多智能体会话客户端在打包安装之后出现的所有启动失败问题以及对应的排查步骤'
    const title = extractSessionTitle(long)
    expect(title.length).toBeLessThanOrEqual(24)
    expect(title.endsWith('…')).toBe(true)
  })

  it('空输入返回空字符串', () => {
    expect(extractSessionTitle('   ')).toBe('')
  })
})
