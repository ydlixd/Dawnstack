import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { findNodeRuntime, nodeRuntimeBinDir, prependNodeRuntimePath, resetNodeRuntimeCache } from '@main/utils/node-runtime'

describe('Node runtime resolver', () => {
  it('finds a modern Node runtime (>=18) and prepends it to PATH', () => {
    resetNodeRuntimeCache()
    const exe = findNodeRuntime()
    expect(exe).toBeTruthy()
    expect(fs.existsSync(exe!)).toBe(true)
    const bin = nodeRuntimeBinDir()
    expect(bin).toBeTruthy()
    const env = prependNodeRuntimePath({ PATH: '/old/path' })
    expect(String(env.PATH || env.Path || '').split(require('node:path').delimiter)[0]).toBe(bin)
  })
})
