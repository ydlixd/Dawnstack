import fs from 'node:fs'
import path from 'node:path'
import initSqlJs, { type Database as SqlDatabase, type SqlValue } from 'sql.js'
import { MIGRATIONS } from './migrations'

export type SqlParams = SqlValue[]

/**
 * SQLite 访问层：开发阶段使用 sql.js（WASM，零原生依赖，便于跨平台构建与测试），
 * 对外暴露与 better-sqlite3 等价的精简 API；后续如需切换原生驱动，只需替换本类实现。
 */
export class Db {
  private db: SqlDatabase | null = null
  private saveTimer: NodeJS.Timeout | null = null

  constructor(private readonly filePath?: string) {}

  async open(): Promise<void> {
    const SQL = await initSqlJs()
    if (this.filePath && fs.existsSync(this.filePath)) {
      const buf = fs.readFileSync(this.filePath)
      this.db = new SQL.Database(new Uint8Array(buf))
    } else {
      this.db = new SQL.Database()
    }
    this.db.run('PRAGMA foreign_keys = ON;')
    this.migrate()
    if (this.filePath) this.flush()
  }

  private get d(): SqlDatabase {
    if (!this.db) throw new Error('Database is not open')
    return this.db
  }

  private migrate(): void {
    this.d.run(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);`)
    const rows = this.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version')
    const applied = new Set(rows.map((r) => r.version))
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue
      this.d.run('BEGIN')
      try {
        this.d.run(m.sql)
        const stmt = this.d.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        stmt.run([m.version, Date.now()])
        stmt.free()
        this.d.run('COMMIT')
      } catch (e) {
        this.d.run('ROLLBACK')
        throw e
      }
    }
  }

  exec(sql: string): void {
    this.d.run(sql)
    this.scheduleSave()
  }

  run(sql: string, params: SqlParams = []): void {
    const stmt = this.d.prepare(sql)
    try {
      stmt.run(params)
    } finally {
      stmt.free()
    }
    this.scheduleSave()
  }

  all<T = Record<string, SqlValue>>(sql: string, params: SqlParams = []): T[] {
    const stmt = this.d.prepare(sql)
    const out: T[] = []
    try {
      stmt.bind(params)
      while (stmt.step()) {
        out.push(stmt.getAsObject() as unknown as T)
      }
    } finally {
      stmt.free()
    }
    return out
  }

  get<T = Record<string, SqlValue>>(sql: string, params: SqlParams = []): T | undefined {
    return this.all<T>(sql, params)[0]
  }

  tx<T>(fn: () => T): T {
    this.d.run('BEGIN')
    try {
      const res = fn()
      this.d.run('COMMIT')
      this.scheduleSave()
      return res
    } catch (e) {
      this.d.run('ROLLBACK')
      throw e
    }
  }

  private scheduleSave(): void {
    if (!this.filePath) return
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.flush()
    }, 80)
  }

  flush(): void {
    if (!this.filePath || !this.db) return
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const data = this.db.export()
    const tmp = this.filePath + '.tmp'
    fs.writeFileSync(tmp, Buffer.from(data))
    fs.renameSync(tmp, this.filePath)
  }

  close(): void {
    this.flush()
    this.db?.close()
    this.db = null
  }
}
