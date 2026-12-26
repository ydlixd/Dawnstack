import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { TextDecoder } from 'node:util'

export interface LocalAccount {
  username: string
  password: string
  displayName: string
}

/**
 * 本地账号初始化：不再内置任何可登录的固定口令。
 * - 已有 accounts.json、安装投放的 initial-account.ini 时沿用；
 * - 新建环境自动创建 admin 账号并生成高熵随机口令，仅写入用户数据目录的 first-login.txt；
 *   first-login.txt 在首次成功登录后自动删除。
 */
const FIRST_LOGIN_USERNAME = 'admin'
const FIRST_LOGIN_FILE = 'first-login.txt'

interface StoredAccount {
  username: string
  passwordHash: string
  salt: string
  displayName: string
  /** 在线账号也可用用户名（昵称）登录；本地离线缓存同时记录两个登录别名。 */
  aliases?: string[]
  /** 首次运行自动创建的账号（其初始口令保存在 first-login.txt，登录成功后删除该文件）。 */
  bootstrap?: boolean
}

let accountsFile = ''
let storedAccounts: StoredAccount[] | null = null

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 32).toString('hex')
}

function decodeAccountFile(buf: Buffer): string {
  for (const enc of ['utf-8', 'gbk', 'utf-16le']) {
    try {
      return new TextDecoder(enc, { fatal: enc === 'utf-8' }).decode(buf)
    } catch {
      // try next encoding
    }
  }
  return buf.toString('utf8')
}

function parseIni(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith(';') || line.startsWith('[')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    let val = line.slice(idx + 1).trim()
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1)
    out[key] = val
  }
  return out
}

function installerAccountCandidates(userDataDir: string, commonDataDir?: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (p: string): void => {
    const abs = path.resolve(p)
    const key = abs.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(abs)
  }
  if (userDataDir) push(path.join(userDataDir, 'initial-account.ini'))
  const commonRoots = commonDataDir !== undefined ? [commonDataDir] : [process.env.ProgramData, process.env.ALLUSERSPROFILE, 'C:\\ProgramData']
  for (const root of commonRoots) {
    if (root) {
      push(path.join(String(root), 'dawnstack', 'initial-account.ini'))
      // 兼容旧版所有用户安装写入的 ProgramData\qianshou
      push(path.join(String(root), 'qianshou', 'initial-account.ini'))
    }
  }
  return out
}

function readAppliedSignatures(markerFile: string): Set<string> {
  try {
    if (!fs.existsSync(markerFile)) return new Set()
    return new Set(
      fs
        .readFileSync(markerFile, 'utf8')
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
    )
  } catch {
    return new Set()
  }
}

function accountsDbHasData(accountsPath: string): boolean {
  try {
    if (!fs.existsSync(accountsPath)) return false
    const raw = JSON.parse(fs.readFileSync(accountsPath, 'utf8')) as { accounts?: unknown[] }
    return Array.isArray(raw.accounts) && raw.accounts.length > 0
  } catch {
    return false
  }
}

function firstLoginFile(): string {
  return accountsFile ? path.join(path.dirname(accountsFile), FIRST_LOGIN_FILE) : ''
}

function removeFirstLoginFile(): void {
  const file = firstLoginFile()
  if (!file) return
  try {
    fs.unlinkSync(file)
  } catch {
    // ignore: 文件不存在或已被删除
  }
}

/**
 * 为全新用户数据目录创建随机口令的本机管理员账号。
 * 口令只以 scrypt 摘要写入 accounts.json，明文仅保存在 first-login.txt 供用户首次登录读取。
 */
function createFirstLoginAccount(): StoredAccount | null {
  if (!accountsFile) return null
  const password = crypto.randomBytes(18).toString('base64url')
  const salt = crypto.randomBytes(16).toString('hex')
  const account: StoredAccount = {
    username: FIRST_LOGIN_USERNAME,
    salt,
    passwordHash: hashPassword(password, salt),
    displayName: '本机管理员',
    bootstrap: true
  }
  fs.mkdirSync(path.dirname(accountsFile), { recursive: true })
  fs.writeFileSync(accountsFile, JSON.stringify({ accounts: [account] }, null, 2), 'utf8')
  const file = firstLoginFile()
  const content = [
    'Dawnstack 首次登录凭据',
    '',
    `用户名：${account.username}`,
    `初始口令：${password}`,
    '',
    '首次成功登录后本文件会自动删除。请勿提交到版本控制或分享给他人。',
    '如果忘记口令：退出应用，删除用户数据目录中的 accounts.json 与 first-login.txt，再次启动会生成新的初始口令。'
  ].join('\n') + '\n'
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // Windows 上 chmod 可能不生效，文件仍位于当前用户的用户数据目录。
  }
  return account
}

/**
 * 读取安装包写入的初始账号文件（initial-account.ini）并转换为加密存储的 accounts.json。
 * 兼容按用户安装（%APPDATA%\dawnstack）与所有用户安装（%ProgramData%\dawnstack，NSIS allusers 上下文）；
 * 旧版 %ProgramData%\qianshou 作为迁移兼容路径保留。
 * 存在多个初始文件时仅采用最新写入的一个，其余标记后忽略，避免旧安装账号覆盖新账号。
 */
function adoptInstallerAccount(userDataDir: string, commonDataDir?: string): void {
  const markerFile = path.join(userDataDir, 'installer-account-adopted.txt')
  const accountsPath = path.join(userDataDir, 'accounts.json')
  const applied = accountsDbHasData(accountsPath) ? readAppliedSignatures(markerFile) : new Set<string>()
  type Candidate = { file: string; sig: string; mtimeMs: number; priority: number }
  const candidates: Candidate[] = []
  installerAccountCandidates(userDataDir, commonDataDir).forEach((file, priority) => {
    try {
      if (!fs.existsSync(file)) return
      const st = fs.statSync(file)
      candidates.push({ file, sig: `${file}|${st.size}|${st.mtimeMs}`, mtimeMs: st.mtimeMs, priority })
    } catch {
      // ignore
    }
  })
  if (candidates.length === 0) return
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.priority - b.priority)
  let adoptedAny = false
  let changedMarker = false
  for (const cand of candidates) {
    try {
      if (applied.has(cand.sig)) {
        // 已导入过但文件仍残留（如无删除权限），不再重复覆盖 accounts.json
        try {
          fs.unlinkSync(cand.file)
        } catch {
          // ignore
        }
        continue
      }
      if (adoptedAny) {
        // 已有更新的安装账号被采用，旧文件只标记忽略并尝试清理
        applied.add(cand.sig)
        changedMarker = true
        try {
          fs.unlinkSync(cand.file)
        } catch {
          // ignore
        }
        continue
      }
      const ini = parseIni(decodeAccountFile(fs.readFileSync(cand.file)))
      const username = (ini.username || '').trim()
      const password = ini.password ?? ''
      if (!username || !password) {
        applied.add(cand.sig)
        changedMarker = true
        try {
          fs.unlinkSync(cand.file)
        } catch {
          // ignore
        }
        continue
      }
      const salt = crypto.randomBytes(16).toString('hex')
      const account: StoredAccount = {
        username,
        salt,
        passwordHash: hashPassword(password, salt),
        displayName: (ini.displayname || '').trim() || '系统管理员'
      }
      fs.mkdirSync(userDataDir, { recursive: true })
      fs.writeFileSync(accountsPath, JSON.stringify({ accounts: [account] }, null, 2), 'utf8')
      storedAccounts = [account]
      adoptedAny = true
      applied.add(cand.sig)
      changedMarker = true
      try {
        fs.unlinkSync(cand.file)
      } catch {
        // ignore: 无删除权限时由 marker 防止重复导入
      }
    } catch {
      // 忽略格式错误的初始账号文件
      try {
        fs.unlinkSync(cand.file)
      } catch {
        // ignore
      }
    }
  }
  if (changedMarker) {
    try {
      fs.writeFileSync(markerFile, Array.from(applied).join('\n') + '\n', 'utf8')
    } catch {
      // ignore
    }
  }
}

function loadStoredAccounts(): StoredAccount[] {
  if (storedAccounts) return storedAccounts
  if (!accountsFile) return []
  try {
    if (!fs.existsSync(accountsFile)) return []
    const raw = JSON.parse(fs.readFileSync(accountsFile, 'utf8')) as { accounts?: StoredAccount[] }
    const list = Array.isArray(raw.accounts)
      ? raw.accounts.filter((a) => a && typeof a.username === 'string' && typeof a.passwordHash === 'string' && typeof a.salt === 'string')
      : []
    return list
  } catch {
    return []
  }
}

/** 初始化本地账号存储（主进程启动时调用；传入 userData 目录与可选的公共数据目录） */
export function configureLocalAccounts(
  userDataDir: string,
  commonDataDir?: string
): void {
  storedAccounts = null
  accountsFile = userDataDir ? path.join(userDataDir, 'accounts.json') : ''
  if (!userDataDir) return
  adoptInstallerAccount(userDataDir, commonDataDir)
  const loaded = loadStoredAccounts()
  if (loaded.length > 0) {
    storedAccounts = loaded
    // 安装账号/已有账号接管后，旧的首次登录明文文件不应继续保留。
    if (!loaded.some((account) => account.bootstrap === true)) removeFirstLoginFile()
    return
  }
  const created = createFirstLoginAccount()
  storedAccounts = created ? [created] : null
}

export function verifyLocalAccount(username: string, password: string): LocalAccount | null {
  const u = String(username ?? '').trim()
  const p = String(password ?? '')
  if (!u || !p) return null
  // 安装包已配置账号时仅允许安装时设置的账号登录；否则使用内置账号（开发/升级兼容）
  const stored = (() => {
    if (storedAccounts) return storedAccounts
    if (accountsFile) {
      const loaded = loadStoredAccounts()
      if (loaded.length > 0) {
        storedAccounts = loaded
        return loaded
      }
    }
    return [] as StoredAccount[]
  })()
  if (stored.length > 0) {
    const found = stored.find(
      (a) => a.username.toLowerCase() === u.toLowerCase() || (Array.isArray(a.aliases) && a.aliases.some((alias) => String(alias).toLowerCase() === u.toLowerCase()))
    )
    if (!found) return null
    try {
      const hash = hashPassword(p, found.salt)
      const a = Buffer.from(hash, 'hex')
      const b = Buffer.from(found.passwordHash, 'hex')
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        // 首次成功登录后不再保留明文初始口令。
        removeFirstLoginFile()
        return { username: found.username, password: p, displayName: found.displayName || '系统管理员' }
      }
    } catch {
      // ignore
    }
    return null
  }
  return null
}

/**
 * 可选的在线账号校验地址。公开版默认不配置；部署者可通过
 * DAWNSTACK_DOWNLOAD_AUTH_URL 或调用参数显式接入自己的账号服务。
 */
const DOWNLOAD_ACCOUNT_VERIFY_URL = ''

export interface DownloadAccountVerifyOptions {
  endpoint?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/**
 * 用可选在线账号服务的用户名（昵称）或邮箱 + 密码做在线校验。校验成功不创建浏览器会话，
 * 由调用方决定是否把凭据摘要缓存到本机 accounts.json。
 */
export async function verifyDownloadAccountOnline(
  identifier: string,
  password: string,
  options: DownloadAccountVerifyOptions = {}
): Promise<LocalAccount | null> {
  const u = String(identifier ?? '').trim()
  const p = String(password ?? '')
  if (!u || !p) return null
  const endpoint = options.endpoint || process.env.DAWNSTACK_DOWNLOAD_AUTH_URL || DOWNLOAD_ACCOUNT_VERIFY_URL
  // 没有配置在线账号服务时，仅使用本机账号（accounts.json / 首次初始化账号）。
  if (!endpoint) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 12000)
  try {
    const res = await (options.fetchImpl || fetch)(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Dawnstack-Client/1.0' },
      body: JSON.stringify({ identifier: u, password: p }),
      signal: controller.signal
    })
    if (res.status === 401 || res.status === 400) return null
    if (!res.ok) throw new Error(`在线账号校验失败（HTTP ${res.status}）`)
    const data = (await res.json()) as { ok?: boolean; user?: { email?: string; nickname?: string; displayName?: string } }
    const user = data && data.ok ? data.user : null
    if (!user || (!user.email && !user.nickname)) return null
    return {
      username: String(user.email || u).trim(),
      password: p,
      displayName: String(user.displayName || user.nickname || user.email || u).trim() || u
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 把在线校验成功的账号转换为本机 scrypt 摘要并持久化（合并已有本机账号，不覆盖安装 / 旧账号）。 */
function rememberDownloadAccount(account: LocalAccount, aliases: string[]): void {
  if (!accountsFile) return
  let list: StoredAccount[] = []
  try {
    if (fs.existsSync(accountsFile)) {
      const raw = JSON.parse(fs.readFileSync(accountsFile, 'utf8')) as { accounts?: StoredAccount[] }
      if (Array.isArray(raw.accounts)) list = raw.accounts.filter((a) => a && typeof a.username === 'string' && typeof a.passwordHash === 'string' && typeof a.salt === 'string')
    }
  } catch {
    list = []
  }
  const lower = account.username.toLowerCase()
  list = list.filter((a) => a.username.toLowerCase() !== lower)
  const salt = crypto.randomBytes(16).toString('hex')
  list.unshift({
    username: account.username,
    salt,
    passwordHash: hashPassword(account.password, salt),
    displayName: account.displayName || '本机用户',
    aliases: Array.from(new Set(aliases.map((x) => String(x || '').trim()).filter(Boolean)))
  })
  try {
    fs.mkdirSync(path.dirname(accountsFile), { recursive: true })
    fs.writeFileSync(accountsFile, JSON.stringify({ accounts: list }, null, 2), 'utf8')
    storedAccounts = list
    // 已有账号成功登录后，不再保留首次运行的明文初始口令。
    removeFirstLoginFile()
  } catch {
    // 缓存失败不影响本次已通过的在线校验。
  }
}

export interface DownloadAccountRegistrationInput {
  email: string
  nickname: string
  password: string
}

/**
 * 在可选的在线账号服务注册新账号，成功后同样缓存本机 scrypt 摘要，随后可直接登录客户端。
 * 注册接口只创建账号，不把浏览器会话 Cookie 带回桌面端；密码只用于当次 HTTPS 请求与本地摘要。
 */
export async function registerDownloadAccountOnline(
  input: DownloadAccountRegistrationInput,
  options: DownloadAccountVerifyOptions & { registerEndpoint?: string } = {}
): Promise<LocalAccount> {
  const email = String(input?.email ?? '').trim()
  const nickname = String(input?.nickname ?? '').trim()
  const password = String(input?.password ?? '')
  const endpoint =
    options.registerEndpoint ||
    process.env.DAWNSTACK_DOWNLOAD_REGISTER_URL ||
    ''
  if (!endpoint) {
    throw new Error('未配置在线账号注册服务（DAWNSTACK_DOWNLOAD_REGISTER_URL）；请使用首次启动生成的本机账号登录')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15000)
  let res: Response
  try {
    res = await (options.fetchImpl || fetch)(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Dawnstack-Client/1.0' },
      body: JSON.stringify({ email, nickname, password }),
      signal: controller.signal
    })
  } catch (e) {
    const reason = e instanceof Error && e.name === 'AbortError' ? '请求超时' : e instanceof Error ? e.message : String(e)
    throw new Error(`无法连接在线账号注册服务：${reason}`)
  } finally {
    clearTimeout(timer)
  }

  type RegisterResponse = { ok?: boolean; error?: string; user?: { email?: string; nickname?: string; displayName?: string } }
  let data: RegisterResponse | null = null
  try {
    data = (await res.json()) as RegisterResponse
  } catch {
    data = null
  }
  if (!res.ok) {
    const serverMessage = data && typeof data.error === 'string' ? data.error.trim() : ''
    throw new Error(serverMessage || `在线账号注册失败（HTTP ${res.status}）`)
  }
  const user = data && data.ok ? data.user : null
  if (!user || (!user.email && !user.nickname)) throw new Error('在线账号服务返回的注册结果格式异常，请稍后重试')
  const account: LocalAccount = {
    username: String(user.email || email).trim(),
    password,
    displayName: String(user.nickname || user.displayName || nickname).trim() || nickname || email
  }
  rememberDownloadAccount(account, [nickname, email, account.displayName])
  return account
}

export interface AuthenticateAccountResult {
  account: LocalAccount | null
  /** 在线校验因网络原因失败时的说明（区别于账号 / 密码错误）。 */
  remoteError?: string
}

/**
 * 客户端登录统一入口：先验证本机已保存账号（首次初始化、安装账号或曾登录过的在线账号），
 * 未命中且配置了在线账号服务时才进行在线校验；成功后缓存本地 scrypt 摘要，后续可离线登录。
 */
export async function authenticateAccount(
  identifier: string,
  password: string,
  options: DownloadAccountVerifyOptions & { online?: boolean } = {}
): Promise<AuthenticateAccountResult> {
  const local = verifyLocalAccount(identifier, password)
  if (local) return { account: local }
  if (options.online === false) return { account: null }
  try {
    const remote = await verifyDownloadAccountOnline(identifier, password, options)
    if (!remote) return { account: null }
    rememberDownloadAccount(remote, [identifier, remote.displayName])
    return { account: remote }
  } catch (e) {
    return { account: null, remoteError: e instanceof Error ? e.message : String(e) }
  }
}
