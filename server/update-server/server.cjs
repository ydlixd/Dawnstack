#!/usr/bin/env node
/**
 * Dawnstack 自动更新服务端（零外部依赖）
 *
 * 环境变量：
 *   UPDATE_HOST         监听地址，默认 127.0.0.1（反向代理后使用；如需对外暴露需显式设置）
 *   UPDATE_PORT         监听端口，默认 8090
 *   UPDATE_DATA_DIR     数据目录，默认 ./data
 *   UPDATE_ADMIN_TOKEN  管理令牌（必填，≥16 位；未设置时管理接口全部拒绝）
 *   UPDATE_MAX_UPLOAD_MB 单次上传包大小上限（MB），默认 1024
 *   UPDATE_PUBLIC_URL   对外访问地址（可选，用于 Nginx 反向代理后生成下载链接）
 *
 * 接口：
 *   GET  /health                     健康检查
 *   GET  /update.json                最新更新清单（客户端"软件更新清单 URL"填写此地址）
 *   GET  /download/:filename         下载更新包（支持 Range 断点续传）
 *   GET  /api/releases               查看发布记录（需管理令牌）
 *   POST /api/releases?version=&filename=&notes=&mandatory=true  上传安装包并发布（需管理令牌，请求体为二进制文件）
 */
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { URL } = require('node:url')

const ALLOWED_EXT = new Set(['.exe', '.msi', '.zip', '.dmg', '.pkg', '.appimage'])
const MAX_NOTES_LEN = 8000
const DEFAULT_MAX_UPLOAD_MB = 1024

function sanitizeFilename(name) {
  const base = path.basename(String(name || '').trim())
  return base.replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
}

/** 常量时间比较，避免按字符比较泄露令牌前缀（安全修复 H-1） */
function safeTokenEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8')
  const right = Buffer.from(String(b || ''), 'utf8')
  if (left.length !== right.length) return false
  return crypto.timingSafeEqual(left, right)
}

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload, null, 2), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Update-Token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  })
  res.end(body)
}

function createUpdateServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.UPDATE_DATA_DIR || path.join(__dirname, 'data'))
  const packagesDir = path.join(dataDir, 'packages')
  const manifestPath = path.join(dataDir, 'manifest.json')
  const releasesPath = path.join(dataDir, 'releases.json')
  // add by ydlixd 2026-12-23: 安全修复 H-1，移除硬编码默认管理令牌；未配置时不启用管理接口（fail-closed）
  const adminToken = String(options.adminToken || process.env.UPDATE_ADMIN_TOKEN || '').trim()
  if (adminToken && adminToken.length < 16) {
    throw new Error('UPDATE_ADMIN_TOKEN 至少需要 16 个字符')
  }
  const maxUploadBytes = Math.max(1, Number(options.maxUploadMb || process.env.UPDATE_MAX_UPLOAD_MB || DEFAULT_MAX_UPLOAD_MB)) * 1024 * 1024
  const publicUrl = String(options.publicUrl || process.env.UPDATE_PUBLIC_URL || '').replace(/\/+$/, '')
  fs.mkdirSync(packagesDir, { recursive: true })

  const readJson = (file, fallback) => {
    try {
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback
    } catch {
      return fallback
    }
  }
  const buildManifestForResponse = (manifest, req) => {
    if (!manifest) return null
    const base = publicUrl || `http://${req.headers.host || `localhost:${process.env.UPDATE_PORT || 8090}`}`
    return {
      version: manifest.version,
      notes: manifest.notes || '',
      url: `${base}/download/${encodeURIComponent(manifest.filename)}`,
      sha256: manifest.sha256,
      publishedAt: manifest.publishedAt,
      mandatory: !!manifest.mandatory,
      size: manifest.size
    }
  }
  const checkAdmin = (req) => {
    if (!adminToken) return false
    const headerToken = String(req.headers['x-update-token'] || '')
    const auth = String(req.headers.authorization || '')
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
    return safeTokenEqual(headerToken, adminToken) || safeTokenEqual(bearer, adminToken)
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Update-Token',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
        })
        res.end()
        return
      }
      const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
      const pathname = decodeURIComponent(u.pathname)

      if (req.method === 'GET' && pathname === '/health') {
        json(res, 200, { status: 'ok', service: 'dawnstack-update-server', dataDir })
        return
      }
      if (req.method === 'GET' && (pathname === '/update.json' || pathname === '/')) {
        const manifest = readJson(manifestPath, null)
        if (!manifest) {
          json(res, 404, { error: '尚未发布更新包' })
          return
        }
        json(res, 200, buildManifestForResponse(manifest, req))
        return
      }
      if (req.method === 'GET' && pathname.startsWith('/download/')) {
        const filename = sanitizeFilename(pathname.slice('/download/'.length))
        const manifest = readJson(manifestPath, null)
        const filePath = path.join(packagesDir, filename)
        if (!filename || !fs.existsSync(filePath)) {
          json(res, 404, { error: '更新包不存在' })
          return
        }
        const stat = fs.statSync(filePath)
        const range = String(req.headers.range || '')
        const headers = {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=300',
          'Access-Control-Allow-Origin': '*',
          'X-Update-Sha256': manifest && manifest.filename === filename ? manifest.sha256 : ''
        }
        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(range)
          if (m) {
            const start = m[1] ? Number(m[1]) : 0
            const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1
            if (start >= 0 && start <= end && start < stat.size) {
              headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`
              headers['Content-Length'] = end - start + 1
              res.writeHead(206, headers)
              fs.createReadStream(filePath, { start, end }).pipe(res)
              return
            }
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
            res.end()
            return
          }
        }
        headers['Content-Length'] = stat.size
        res.writeHead(200, headers)
        fs.createReadStream(filePath).pipe(res)
        return
      }
      if (req.method === 'GET' && pathname === '/api/releases') {
        if (!checkAdmin(req)) {
          json(res, 401, { error: '管理令牌无效' })
          return
        }
        json(res, 200, { latest: buildManifestForResponse(readJson(manifestPath, null), req), releases: readJson(releasesPath, []) })
        return
      }
      if (req.method === 'POST' && pathname === '/api/releases') {
        if (!checkAdmin(req)) {
          json(res, 401, { error: '管理令牌无效' })
          return
        }
        const version = String(u.searchParams.get('version') || req.headers['x-version'] || '').trim()
        if (!version) {
          json(res, 400, { error: '缺少 version 参数' })
          return
        }
        const filename = sanitizeFilename(u.searchParams.get('filename') || req.headers['x-filename'] || `Dawnstack-Setup-${version}.exe`)
        const ext = path.extname(filename).toLowerCase()
        if (!ALLOWED_EXT.has(ext)) {
          json(res, 400, { error: `不支持的更新包类型：${ext || '(无扩展名)'}` })
          return
        }
        const notes = String(u.searchParams.get('notes') || '').slice(0, MAX_NOTES_LEN)
        const mandatory = ['1', 'true', 'yes'].includes(String(u.searchParams.get('mandatory') || '').toLowerCase())
        const declaredLength = Number(req.headers['content-length'] || 0)
        if (declaredLength > maxUploadBytes) {
          json(res, 413, { error: '更新包超过大小上限' })
          req.resume()
          return
        }
        const tmpPath = path.join(packagesDir, `.${filename}.${Date.now()}.uploading`)
        const finalPath = path.join(packagesDir, filename)
        const hash = crypto.createHash('sha256')
        let size = 0
        try {
          await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(tmpPath)
            req.on('data', (chunk) => {
              size += chunk.length
              // add by ydlixd 2026-12-23: 安全修复 H-1，流式上传期间硬限制大小，防止磁盘写满 DoS
              if (size > maxUploadBytes) {
                req.unpipe(out)
                out.destroy()
                req.destroy()
                reject(new Error('更新包超过大小上限'))
                return
              }
              hash.update(chunk)
            })
            req.on('error', reject)
            req.on('aborted', () => reject(new Error('上传中断')))
            out.on('error', reject)
            req.pipe(out)
            out.on('finish', resolve)
          })
          if (size <= 0) throw new Error('更新包内容为空')
          if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true })
          fs.renameSync(tmpPath, finalPath)
        } catch (e) {
          try {
            if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true })
          } catch {
            // ignore
          }
          json(res, 400, { error: `上传失败：${e.message}` })
          return
        }
        const sha256 = hash.digest('hex')
        const publishedAt = new Date().toISOString().slice(0, 10)
        const manifest = { version, filename, notes, sha256, size, publishedAt, mandatory }
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
        const releases = readJson(releasesPath, [])
        releases.unshift(manifest)
        fs.writeFileSync(releasesPath, JSON.stringify(releases.slice(0, 100), null, 2), 'utf8')
        json(res, 200, { ok: true, manifest: buildManifestForResponse(manifest, req), feedUrl: `${publicUrl || `http://${req.headers.host}`}/update.json` })
        return
      }
      json(res, 404, { error: 'Not Found' })
    } catch (e) {
      json(res, 500, { error: e instanceof Error ? e.message : String(e) })
    }
  })
  return server
}

if (require.main === module) {
  // add by ydlixd 2026-12-23: 安全修复 H-1，默认仅监听本机回环，避免无鉴权更新服务暴露到公网
  const host = process.env.UPDATE_HOST || '127.0.0.1'
  const port = Number(process.env.UPDATE_PORT || 8090)
  const server = createUpdateServer()
  server.listen(port, host, () => {
    console.log(`[update-server] listening on http://${host}:${port}`)
    console.log(`[update-server] update feed: http://localhost:${port}/update.json`)
    console.log(`[update-server] data dir: ${path.resolve(process.env.UPDATE_DATA_DIR || path.join(__dirname, 'data'))}`)
    if (!String(process.env.UPDATE_ADMIN_TOKEN || '').trim()) {
      console.warn('[update-server] WARN: UPDATE_ADMIN_TOKEN 未设置，所有管理接口将拒绝访问（fail-closed）')
    }
  })
}

module.exports = { createUpdateServer }
