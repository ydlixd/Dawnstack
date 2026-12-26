import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { authenticateAccount, configureLocalAccounts, registerDownloadAccountOnline, verifyDownloadAccountOnline, verifyLocalAccount } from '@main/services/auth.service'

const tempDirs: string[] = []

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function readFirstLogin(dir: string): { username: string; password: string; text: string } {
  const text = fs.readFileSync(path.join(dir, 'first-login.txt'), 'utf8')
  const userMatch = /^用户名：(.+)$/m.exec(text)
  const passMatch = /^初始口令：(.+)$/m.exec(text)
  if (!userMatch || !passMatch) throw new Error('首次登录文件格式异常')
  return { username: userMatch[1].trim(), password: passMatch[1].trim(), text }
}

afterEach(() => {
  configureLocalAccounts('')
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 上临时目录偶发占用时不影响其余用例
    }
  }
})

describe('本地登录校验', () => {
  it('全新用户目录生成随机本机账号，不使用固定口令，首次成功登录后删除明文文件', () => {
    const dir = tempDir('qs-auth-bootstrap-')
    configureLocalAccounts(dir, path.join(dir, 'common'))
    const credential = readFirstLogin(dir)
    expect(credential.username).toBe('admin')
    expect(credential.password.length).toBeGreaterThanOrEqual(20)
    // 旧的内置弱口令不再可登录，也没有其它默认账号。
    expect(verifyLocalAccount('admin', 'not-a-valid-password')).toBeNull()
    expect(verifyLocalAccount('demo', 'not-a-valid-password')).toBeNull()
    expect(verifyLocalAccount('', credential.password)).toBeNull()
    expect(verifyLocalAccount(credential.username, 'wrong')).toBeNull()

    const account = verifyLocalAccount(credential.username, credential.password)
    expect(account).toMatchObject({ username: 'admin', displayName: '本机管理员' })
    expect(fs.existsSync(path.join(dir, 'first-login.txt'))).toBe(false)
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')) as {
      accounts: { passwordHash: string; bootstrap?: boolean }[]
    }
    expect(stored.accounts).toHaveLength(1)
    expect(stored.accounts[0].passwordHash).not.toContain(credential.password)
    expect(stored.accounts[0].bootstrap).toBe(true)

    // 已经初始化后再次启动：不重新生成口令，也不把已删除的明文文件写回。
    configureLocalAccounts(dir, path.join(dir, 'common'))
    expect(fs.existsSync(path.join(dir, 'first-login.txt'))).toBe(false)
    expect(verifyLocalAccount(credential.username, credential.password)?.username).toBe('admin')
  })

  it('两次全新初始化的初始口令不同，重启仍可读取尚未使用的初始口令', () => {
    const dirA = tempDir('qs-auth-random-a-')
    const dirB = tempDir('qs-auth-random-b-')
    configureLocalAccounts(dirA, path.join(dirA, 'common'))
    configureLocalAccounts(dirB, path.join(dirB, 'common'))
    const a = readFirstLogin(dirA)
    const b = readFirstLogin(dirB)
    expect(a.password).not.toBe(b.password)

    // 未登录就退出重启：账号与明文初始文件仍在，用户仍可首次登录。
    configureLocalAccounts(dirA, path.join(dirA, 'common'))
    expect(fs.existsSync(path.join(dirA, 'first-login.txt'))).toBe(true)
    expect(verifyLocalAccount(a.username, a.password)).not.toBeNull()
  })

  it('安装包写入初始账号后转换为加密账号，仅安装时设置的账号可登录', () => {
    const dir = tempDir('qs-auth-')
    const commonDir = tempDir('qs-auth-common-')
    fs.writeFileSync(
      path.join(dir, 'initial-account.ini'),
      '[account]\r\nusername=zhangsan\r\npassword=Pass@2026\r\ndisplayname=张三\r\n',
      'utf8'
    )
    configureLocalAccounts(dir, commonDir)
    expect(fs.existsSync(path.join(dir, 'initial-account.ini'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'first-login.txt'))).toBe(false)
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')) as { accounts: { passwordHash: string }[] }
    expect(stored.accounts).toHaveLength(1)
    expect(stored.accounts[0].passwordHash).not.toContain('Pass@2026')
    expect(verifyLocalAccount('zhangsan', 'Pass@2026')).toMatchObject({ username: 'zhangsan', displayName: '张三' })
    expect(verifyLocalAccount('ZHANGSAN', 'Pass@2026')?.username).toBe('zhangsan')
    expect(verifyLocalAccount('zhangsan', 'wrong')).toBeNull()
    expect(verifyLocalAccount('admin', 'not-a-valid-password')).toBeNull()
    // 重启后从 accounts.json 读取（再次 configure）
    configureLocalAccounts(dir, commonDir)
    expect(verifyLocalAccount('zhangsan', 'Pass@2026')?.displayName).toBe('张三')
  })

  it('所有用户安装时从 ProgramData 读取安装账号并覆盖旧账号', () => {
    const userDir = tempDir('qs-auth-user-')
    const commonDir = tempDir('qs-auth-programdata-')
    fs.mkdirSync(path.join(commonDir, 'dawnstack'), { recursive: true })
    fs.writeFileSync(
      path.join(commonDir, 'dawnstack', 'initial-account.ini'),
      '[account]\r\nusername=admin\r\npassword=NewPass@1\r\ndisplayname=Admin\r\n',
      'latin1'
    )
    // 模拟旧版本残留的 accounts.json
    const salt = '00112233445566778899aabbccddeeff'
    fs.writeFileSync(
      path.join(userDir, 'accounts.json'),
      JSON.stringify({ accounts: [{ username: 'olduser', salt, passwordHash: '00'.repeat(32), displayName: '旧账号' }] }),
      'utf8'
    )
    configureLocalAccounts(userDir, commonDir)
    expect(fs.existsSync(path.join(commonDir, 'dawnstack', 'initial-account.ini'))).toBe(false)
    expect(verifyLocalAccount('olduser', 'anything')).toBeNull()
    expect(verifyLocalAccount('admin', 'NewPass@1')).toMatchObject({ username: 'admin', displayName: 'Admin' })
    expect(verifyLocalAccount('admin', 'not-a-valid-password')).toBeNull()
    const stored = JSON.parse(fs.readFileSync(path.join(userDir, 'accounts.json'), 'utf8')) as { accounts: { username: string }[] }
    expect(stored.accounts[0].username).toBe('admin')
  })

  it('兼容旧版 ProgramData\\qianshou 安装账号', () => {
    const userDir = tempDir('qs-auth-legacy-user-')
    const commonDir = tempDir('qs-auth-legacy-programdata-')
    fs.mkdirSync(path.join(commonDir, 'qianshou'), { recursive: true })
    fs.writeFileSync(
      path.join(commonDir, 'qianshou', 'initial-account.ini'),
      '[account]\r\nusername=legacyadmin\r\npassword=LegacyPass@1\r\ndisplayname=Legacy Admin\r\n',
      'latin1'
    )
    configureLocalAccounts(userDir, commonDir)
    expect(verifyLocalAccount('legacyadmin', 'LegacyPass@1')).toMatchObject({
      username: 'legacyadmin',
      displayName: 'Legacy Admin'
    })
  })

  it('多个初始账号文件并存时采用最新文件，旧文件不会覆盖新账号', () => {
    const userDir = tempDir('qs-auth-user2-')
    const commonDir = tempDir('qs-auth-programdata2-')
    fs.mkdirSync(path.join(commonDir, 'dawnstack'), { recursive: true })
    const oldFile = path.join(commonDir, 'dawnstack', 'initial-account.ini')
    fs.writeFileSync(oldFile, '[account]\r\nusername=old\r\npassword=OldPass1\r\n', 'utf8')
    const oldTime = new Date(Date.now() - 60_000)
    fs.utimesSync(oldFile, oldTime, oldTime)
    const newFile = path.join(userDir, 'initial-account.ini')
    fs.writeFileSync(newFile, '[account]\r\nusername=newuser\r\npassword=NewPass2\r\n', 'utf8')
    configureLocalAccounts(userDir, commonDir)
    expect(verifyLocalAccount('newuser', 'NewPass2')?.username).toBe('newuser')
    expect(verifyLocalAccount('old', 'OldPass1')).toBeNull()
    expect(fs.existsSync(newFile)).toBe(false)
    expect(fs.existsSync(oldFile)).toBe(false)
    configureLocalAccounts(userDir, commonDir)
    expect(verifyLocalAccount('newuser', 'NewPass2')?.username).toBe('newuser')
  })
})

describe('可选的在线账号服务', () => {
  it('未配置在线账号地址时不发起网络请求，也不接受任何固定开发账号', async () => {
    const dir = tempDir('qs-auth-no-online-')
    configureLocalAccounts(dir, path.join(dir, 'common'))
    expect(verifyLocalAccount('admin', 'not-a-valid-password')).toBeNull()
    expect(verifyLocalAccount('demo', 'not-a-valid-password')).toBeNull()
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    expect(await verifyDownloadAccountOnline('anyone', 'any-password', { fetchImpl: fetchImpl as unknown as typeof fetch })).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
    await expect(
      registerDownloadAccountOnline({ email: 'new@example.com', nickname: '新用户', password: 'NewUser!2026Password' })
    ).rejects.toThrow(/未配置在线账号注册服务/)
  })

  it('在线校验下载站用户名与密码，成功后缓存本机 scrypt 摘要并支持邮箱、用户名两种离线登录', async () => {
    const dir = tempDir('qs-auth-download-')
    configureLocalAccounts(dir, path.join(dir, 'common'))
    const password = 'Download!2026Password'
    const fetchImpl = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const sent = JSON.parse(String(init?.body || '{}')) as { identifier: string; password: string }
      if (sent.identifier === '小艾' && sent.password === password) {
        return new Response(JSON.stringify({ ok: true, user: { id: 'du_1', email: 'alice@example.com', nickname: '小艾', displayName: '小艾' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: false, error: 'bad credentials' }), { status: 401 })
    })
    const result = await authenticateAccount('小艾', password, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      endpoint: 'https://accounts.test/api/auth/client-verify'
    })
    expect(result.account).toMatchObject({ username: 'alice@example.com', password, displayName: '小艾' })
    expect(result.remoteError).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')) as { accounts: { username: string; passwordHash: string; aliases?: string[] }[] }
    expect(stored.accounts).toHaveLength(2)
    const online = stored.accounts.find((a) => a.username === 'alice@example.com')
    expect(online?.aliases).toContain('小艾')
    expect(JSON.stringify(stored)).not.toContain(password)
    // 后续离线登录：邮箱与注册用户名（昵称）都可作为用户名，密码为注册密码。
    expect(verifyLocalAccount('alice@example.com', password)).toMatchObject({ displayName: '小艾' })
    expect(verifyLocalAccount('小艾', password)).toMatchObject({ displayName: '小艾' })
    expect(verifyLocalAccount('小艾', 'wrong')).toBeNull()
    // 重启后从磁盘重新加载仍可登录。
    configureLocalAccounts(dir, path.join(dir, 'common'))
    expect(verifyLocalAccount('ALICE@example.com', password)?.displayName).toBe('小艾')
    expect(verifyLocalAccount('小艾', password)?.displayName).toBe('小艾')
  })

  it('在线校验账号或密码错误返回 null；网络错误返回可读 remoteError，不覆盖已有本机账号', async () => {
    const dir = tempDir('qs-auth-download-fail-')
    configureLocalAccounts(dir, path.join(dir, 'common'))
    const bad = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: '用户名或密码不正确' }), { status: 401 }))
    expect(
      await verifyDownloadAccountOnline('unknown', 'wrong-pass', {
        fetchImpl: bad as unknown as typeof fetch,
        endpoint: 'https://accounts.test/api/auth/client-verify'
      })
    ).toBeNull()
    const network = vi.fn(async () => {
      throw new Error('network down')
    })
    const failed = await authenticateAccount('unknown', 'wrong-pass', {
      fetchImpl: network as unknown as typeof fetch,
      endpoint: 'https://accounts.test/api/auth/client-verify'
    })
    expect(failed.account).toBeNull()
    expect(failed.remoteError).toContain('network down')
    const accounts = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')) as { accounts: unknown[] }
    expect(accounts.accounts).toHaveLength(1)
    // 已有本机安装账号仍可离线登录。
    fs.writeFileSync(path.join(dir, 'initial-account.ini'), '[account]\r\nusername=localuser\r\npassword=LocalPass@2026\r\ndisplayname=本地用户\r\n', 'utf8')
    configureLocalAccounts(dir, path.join(dir, 'common'))
    const local = await authenticateAccount('localuser', 'LocalPass@2026', {
      fetchImpl: vi.fn(async () => {
        throw new Error('should not call network')
      }) as unknown as typeof fetch
    })
    expect(local.account).toMatchObject({ username: 'localuser', displayName: '本地用户' })
  })

  it('客户端可在线注册下载站账号，成功后缓存本机摘要并可用用户名或邮箱离线登录', async () => {
    const dir = tempDir('qs-auth-register-')
    configureLocalAccounts(dir, path.join(dir, 'common'))
    const password = 'NewUser!2026Password'
    const calls: { url: unknown; body: { email: string; nickname: string; password: string } }[] = []
    const fetchImpl = vi.fn(async (url: unknown, init?: { body?: string }) => {
      calls.push({ url, body: JSON.parse(String(init?.body || '{}')) })
      return new Response(
        JSON.stringify({ ok: true, user: { id: 'du_9', email: 'newuser@example.com', nickname: '新用户', createdAt: '2026-12-21T00:00:00.000Z' } }),
        { status: 201 }
      )
    })
    const account = await registerDownloadAccountOnline(
      { email: 'newuser@example.com', nickname: '新用户', password },
      { fetchImpl: fetchImpl as unknown as typeof fetch, registerEndpoint: 'https://download.test/api/auth/register' }
    )
    expect(calls[0]).toMatchObject({ url: 'https://download.test/api/auth/register', body: { email: 'newuser@example.com', nickname: '新用户', password } })
    expect(account).toMatchObject({ username: 'newuser@example.com', password, displayName: '新用户' })
    // 注册成功后本机可直接离线登录（邮箱或注册用户名均可）；后续不应再访问网络。
    expect(verifyLocalAccount('新用户', password)).toMatchObject({ displayName: '新用户' })
    expect(verifyLocalAccount('NEWUSER@example.com', password)).toMatchObject({ displayName: '新用户' })
    const stored = fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')
    expect(stored).not.toContain(password)
    expect(stored).toContain('新用户')
    const offline = await authenticateAccount('新用户', password, {
      fetchImpl: vi.fn(async () => {
        throw new Error('should not call network')
      }) as unknown as typeof fetch
    })
    expect(offline.account).toMatchObject({ username: 'newuser@example.com', displayName: '新用户' })
  })

  it('注册冲突、服务端校验错误与网络异常均返回可读提示且不写入本机账号', async () => {
    const dir = tempDir('qs-auth-register-fail-')
    configureLocalAccounts(dir, path.join(dir, 'common'))
    const conflict = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: '该邮箱已注册，请直接登录' }), { status: 409 }))
    await expect(
      registerDownloadAccountOnline(
        { email: 'taken@example.com', nickname: '新用户', password: 'NewUser!2026Password' },
        { fetchImpl: conflict as unknown as typeof fetch, registerEndpoint: 'https://download.test/api/auth/register' }
      )
    ).rejects.toThrow('该邮箱已注册，请直接登录')
    const network = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED')
    })
    await expect(
      registerDownloadAccountOnline(
        { email: 'new@example.com', nickname: '新用户', password: 'NewUser!2026Password' },
        { fetchImpl: network as unknown as typeof fetch, registerEndpoint: 'https://download.test/api/auth/register' }
      )
    ).rejects.toThrow('无法连接在线账号注册服务')
    const accounts = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')) as { accounts: { username: string }[] }
    expect(accounts.accounts.map((a) => a.username)).toEqual(['admin'])
    expect(verifyLocalAccount('新用户', 'NewUser!2026Password')).toBeNull()
  })
})
