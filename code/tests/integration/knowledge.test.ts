import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Db } from '@main/storage/db'
import { KnowledgeService, extractTerms, inferTitle } from '@main/services/knowledge.service'

async function setup(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnstack-kb-'))) {
  const file = path.join(dir, 'kb.db')
  const db = new Db(file)
  await db.open()
  return { dir, db, file, kb: new KnowledgeService(db) }
}

describe('本地知识库（KnowledgeService）', () => {
  it('inferTitle 优先取 Markdown 一级标题，其次取文件名', () => {
    expect(inferTitle('readme.md', '# Dawnstack架构说明\n正文')).toBe('Dawnstack架构说明')
    expect(inferTitle('研发规范与提交约定.docx', '无标题正文')).toBe('研发规范与提交约定')
    expect(inferTitle('', '纯文本')).toBe('未命名文档')
  })

  it('extractTerms 拆分空白词并为中文长词补充二元组', () => {
    const terms = extractTerms('缓存 方案 Cache')
    expect(terms).toContain('缓存')
    expect(terms).toContain('方案')
    expect(terms).toContain('cache')
    const long = extractTerms('本地缓存方案')
    expect(long).toContain('本地缓存方案')
    expect(long).toContain('本地')
    expect(long).toContain('缓存')
    expect(long).toContain('方案')
  })

  it('新增、读取、删除文档', async () => {
    const { kb } = await setup()
    const doc = kb.addText('缓存规范', '本地缓存需要设置 TTL 与容量上限，并记录命中率。', 'cache.md')
    expect(doc.id).toBeTruthy()
    expect(doc.size).toBeGreaterThan(10)
    const got = kb.get(doc.id)
    expect(got.content).toContain('TTL')
    expect(kb.list()).toHaveLength(1)
    expect(kb.list()[0].preview).toContain('本地缓存')
    kb.delete(doc.id)
    expect(kb.list()).toHaveLength(0)
    expect(() => kb.get(doc.id)).toThrowError(/不存在/)
  })

  it('导入文本文件并拒绝不存在/超类型文件', async () => {
    const { kb, dir } = await setup()
    const md = path.join(dir, '架构说明.md')
    fs.writeFileSync(md, '# Dawnstack架构说明\n\n桌面客户端使用 Electron，后端使用 Spring Boot。', 'utf8')
    const doc = kb.importFile(md)
    expect(doc.title).toBe('Dawnstack架构说明')
    expect(doc.filename).toBe('架构说明.md')
    expect(doc.content).toContain('Spring Boot')

    const bin = path.join(dir, 'image.png')
    fs.writeFileSync(bin, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    expect(() => kb.importFile(bin)).toThrowError(/暂不支持该文件类型/)
    expect(() => kb.importFile(path.join(dir, 'missing.md'))).toThrowError(/文件不存在/)
  })

  it('关键词检索按相关度排序并命中标题加权', async () => {
    const { kb } = await setup()
    kb.addText('缓存方案', '介绍缓存方案的设计：TTL、淘汰策略、容量上限。')
    kb.addText('部署手册', '部署步骤中提到了缓存服务与 Redis。')
    kb.addText('发布流程', '与检索无关的内容。')

    const results = kb.search('缓存方案')
    expect(results.length).toBeGreaterThanOrEqual(2)
    expect(results[0].title).toBe('缓存方案')
    expect(results[0].score).toBeGreaterThan(results[1].score)
    expect(results[0].snippet).toContain('缓存')
    expect(results.every((r) => r.title !== '发布流程')).toBe(true)

    const english = kb.search('redis')
    expect(english).toHaveLength(1)
    expect(english[0].title).toBe('部署手册')
    expect(kb.search('   ')).toEqual([])
    expect(kb.search('不存在的关键词xyz')).toEqual([])
  })

  it('更新文档标题/内容/标签，标签参与检索加权', async () => {
    const { kb } = await setup()
    const doc = kb.addText('旧标题', '旧内容', 'a.md', ['旧标签'])
    expect(doc.tags).toEqual(['旧标签'])
    const updated = kb.update(doc.id, { title: '新标题', content: '更新后的正文包含 Redis 缓存说明', tags: ['架构', '缓存', '架构'] })
    expect(updated.title).toBe('新标题')
    expect(updated.content).toContain('Redis')
    expect(updated.tags).toEqual(['架构', '缓存'])
    expect(updated.size).toBeGreaterThan(0)
    // 标签命中（权重高于正文）
    kb.addText('其他文档', '正文中仅提到一次 架构 字样')
    const results = kb.search('架构')
    expect(results[0].id).toBe(doc.id)
    expect(results[0].tags).toContain('架构')
    expect(() => kb.update(doc.id, { content: '   ' })).toThrowError(/不能为空/)
  })

  it('批量导入文件夹：导入支持的文本文件并跳过不支持/超大文件', async () => {
    const { kb, dir } = await setup()
    const folder = path.join(dir, 'kb-folder')
    fs.mkdirSync(path.join(folder, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'a.md'), '# 文档A\n缓存规范正文', 'utf8')
    fs.writeFileSync(path.join(folder, 'sub', 'b.txt'), '子目录中的部署说明', 'utf8')
    fs.writeFileSync(path.join(folder, 'image.png'), Buffer.from([1, 2, 3]))
    fs.writeFileSync(path.join(folder, 'c.json'), '{"k":"v"}', 'utf8')
    const res = kb.importDirectory(folder)
    expect(res.imported).toBe(3)
    expect(res.skipped.map((x) => x.name)).toContain('image.png')
    expect(res.skipped.find((x) => x.name === 'image.png')!.reason).toContain('暂不支持')
    const titles = kb.list().map((d) => d.title).sort()
    expect(titles).toEqual(['b', 'c', '文档A'])
    expect(() => kb.importDirectory(path.join(dir, 'not-exist'))).toThrowError(/目录不存在/)
  })

  it('导出全部为 Markdown：包含 front matter 且文件名去重', async () => {
    const { kb, dir } = await setup()
    kb.addText('缓存规范', '本地缓存 TTL 说明', 'a.md', ['架构', '缓存'])
    kb.addText('缓存规范', '第二篇同名文档', 'b.md')
    const outDir = path.join(dir, 'export-target')
    const res = kb.exportAll(outDir)
    expect(res.count).toBe(2)
    expect(res.dir).toContain('dawnstack-kb-export-')
    const files = fs.readdirSync(res.dir).sort()
    expect(files).toEqual(['缓存规范-2.md', '缓存规范.md'])
    // 同一毫秒创建的文档按 updated_at 排序可能互换文件名，逐文件检查 front matter 与标签
    const contents = files.map((f) => fs.readFileSync(path.join(res.dir, f), 'utf8'))
    expect(contents.every((c) => c.startsWith('---\ntitle: 缓存规范\n'))).toBe(true)
    const tagged = contents.find((c) => c.includes('tags: 架构, 缓存'))
    expect(tagged).toBeTruthy()
    expect(tagged).toContain('本地缓存 TTL 说明')
    expect(contents.some((c) => c.includes('第二篇同名文档'))).toBe(true)
    // 导出的 Markdown 可再次导入
    const kb2 = (await setup()).kb
    const re = kb2.importFile(path.join(res.dir, files[0]))
    expect(re.title).toBe('缓存规范')
  })

  it('导入去重：相同内容哈希跳过，内容变化后可再次导入', async () => {
    const { kb, dir } = await setup()
    const f1 = path.join(dir, 'dup1.md')
    const f2 = path.join(dir, 'dup2.md')
    fs.writeFileSync(f1, '# 规范\n同一份内容', 'utf8')
    fs.writeFileSync(f2, '# 规范\n同一份内容', 'utf8')
    const first = kb.importFile(f1)
    expect(first.title).toBe('规范')
    expect(() => kb.importFile(f2)).toThrowError(/已存在相同内容/)
    fs.writeFileSync(f2, '# 规范\n内容已更新', 'utf8')
    const second = kb.importFile(f2)
    expect(second.id).not.toBe(first.id)
    // 批量导入时重复文件进入 skipped 并给出原因
    const folder = path.join(dir, 'dup-folder')
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'same.md'), '# 规范\n同一份内容', 'utf8')
    fs.writeFileSync(path.join(folder, 'new.md'), '# 新文档\n全新内容', 'utf8')
    const res = kb.importDirectory(folder)
    expect(res.imported).toBe(1)
    expect(res.skipped).toHaveLength(1)
    expect(res.skipped[0].reason).toContain('已存在相同内容')
  })

  it('导入预览：区分新增/重复/不支持类型/超大/空文件', async () => {
    const { kb, dir } = await setup()
    kb.addText('已有文档', '已经存在的内容', 'exists.md')
    const folder = path.join(dir, 'preview-folder')
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'new.md'), '# 新文档\n全新的知识内容', 'utf8')
    fs.writeFileSync(path.join(folder, 'dup.md'), '已经存在的内容', 'utf8')
    fs.writeFileSync(path.join(folder, 'image.png'), Buffer.from([1, 2, 3]))
    fs.writeFileSync(path.join(folder, 'big.txt'), Buffer.alloc(2 * 1024 * 1024 + 10, 0x61))
    fs.writeFileSync(path.join(folder, 'empty.md'), '   ', 'utf8')
    const pv = kb.previewDirectory(folder)
    expect(pv.total).toBe(5)
    expect(pv.newCount).toBe(1)
    expect(pv.duplicateCount).toBe(1)
    expect(pv.skipCount).toBe(3)
    const byName = Object.fromEntries(pv.items.map((i) => [i.name, i]))
    expect(byName['new.md']).toMatchObject({ status: 'new', title: '新文档' })
    expect(byName['dup.md'].status).toBe('duplicate')
    expect(byName['dup.md'].existingTitle).toBe('已有文档')
    expect(byName['dup.md'].reason).toContain('已存在相同内容')
    expect(byName['image.png'].status).toBe('unsupported')
    expect(byName['big.txt'].status).toBe('too_large')
    expect(byName['empty.md'].status).toBe('invalid')
    expect(() => kb.previewDirectory(path.join(dir, 'nope'))).toThrowError(/目录不存在/)
  })

  it('导出合集：单文件包含标题、目录、标签与正文', async () => {
    const { kb, dir } = await setup()
    kb.addText('缓存规范', '本地缓存 TTL 说明', 'a.md', ['缓存'])
    kb.addText('部署手册', '部署步骤与回滚方案', 'b.md')
    const res = kb.exportMerged(path.join(dir, 'merged'))
    expect(res.count).toBe(2)
    expect(fs.existsSync(res.file)).toBe(true)
    const text = fs.readFileSync(res.file, 'utf8')
    expect(text).toContain('# Dawnstack 知识库合集（2 篇）')
    expect(text).toContain('## 目录')
    expect(text).toContain('## 缓存规范')
    expect(text).toContain('标签：缓存')
    expect(text).toContain('本地缓存 TTL 说明')
    expect(text).toContain('## 部署手册')
    expect(text).toContain('部署步骤与回滚方案')
  })

  it('数据持久化：重新打开数据库后文档仍可检索', async () => {
    const first = await setup()
    first.kb.addText('持久化文档', '这里记录了Dawnstack知识库持久化验证内容。')
    first.db.close()
    const db2 = new Db(first.file)
    await db2.open()
    const kb2 = new KnowledgeService(db2)
    expect(kb2.list()).toHaveLength(1)
    expect(kb2.search('持久化验证')[0].title).toBe('持久化文档')
    db2.close()
  })
})
