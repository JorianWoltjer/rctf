import { describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  browserCacheArguments,
  cacheHostNetworkSuccess,
  hasFreshHostNetworkSuccess,
  inspectInDocker,
  isLocalDockerEndpoint,
} from '../../../apps/admin-bot-cli/src/docker'
import {
  loadCliState,
  updateCliState,
} from '../../../apps/admin-bot-cli/src/state'

const MINUTE_MS = 60 * 1000

describe('local runner protocol errors', () => {
  test('handles Docker closing stdin before reading the request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rctf-fake-docker-'))
    const executable = join(
      directory,
      process.platform === 'win32' ? 'docker.cmd' : 'docker'
    )
    await writeFile(
      executable,
      process.platform === 'win32' ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n'
    )
    await chmod(executable, 0o755)

    const previousPath = process.env.PATH
    process.env.PATH = directory
    try {
      await expect(
        inspectInDocker('test-image', 'x'.repeat(1024 * 1024))
      ).rejects.toThrow('Failed to write local runner request')
    } finally {
      if (previousPath === undefined) {
        delete process.env.PATH
      } else {
        process.env.PATH = previousPath
      }
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('Docker host-network cache', () => {
  const ENDPOINT = 'unix:///var/run/docker.sock'

  const withProbe = async (succeededAt: number, endpoint = ENDPOINT) => {
    const directory = await mkdtemp(join(tmpdir(), 'rctf-docker-cache-'))
    await updateCliState(directory, state => ({
      ...state,
      hostNetworkProbe: { endpoint, succeededAt },
    }))
    return directory
  }

  test('accepts successful probes for one hour', async () => {
    const recent = await withProbe(Date.now() - 30 * MINUTE_MS)
    const stale = await withProbe(Date.now() - 61 * MINUTE_MS)

    expect(await hasFreshHostNetworkSuccess(recent, ENDPOINT)).toBe(true)
    expect(await hasFreshHostNetworkSuccess(stale, ENDPOINT)).toBe(false)
  })

  test('rejects probes from another Docker daemon', async () => {
    const directory = await withProbe(Date.now(), 'npipe:////./pipe/other')
    expect(await hasFreshHostNetworkSuccess(directory, ENDPOINT)).toBe(false)
  })

  test('rejects missing, invalid, and future cache entries', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rctf-docker-cache-'))
    expect(await hasFreshHostNetworkSuccess(directory, ENDPOINT)).toBe(false)

    await writeFile(join(directory, 'state.json'), 'invalid')
    expect(await hasFreshHostNetworkSuccess(directory, ENDPOINT)).toBe(false)

    const future = await withProbe(Date.now() + MINUTE_MS)
    expect(await hasFreshHostNetworkSuccess(future, ENDPOINT)).toBe(false)
  })

  test('preserves input history when caching a successful probe', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rctf-docker-cache-'))
    const inputHistory = {
      localTarget: ['http://localhost:8080'],
      inputs: { url: ['previous-input'] },
    }
    await updateCliState(directory, state => ({ ...state, inputHistory }))

    await cacheHostNetworkSuccess(directory, ENDPOINT)
    const state = await loadCliState(directory)
    expect(state.inputHistory).toEqual(inputHistory)
    expect(state.hostNetworkProbe?.endpoint).toBe(ENDPOINT)
  })
})

describe('browser cache isolation', () => {
  test('only the install step can write the shared browser cache', () => {
    expect(browserCacheArguments('inspect')).toEqual([])
    expect(browserCacheArguments('install').join(' ')).not.toContain('readonly')
    expect(browserCacheArguments('run').join(' ')).toContain(
      'dst=/data/browser-cache,readonly'
    )
  })
})

describe('Docker endpoint detection', () => {
  test('accepts local Docker transports', () => {
    expect(isLocalDockerEndpoint('unix:///var/run/docker.sock')).toBe(true)
    expect(isLocalDockerEndpoint('npipe:////./pipe/docker_engine')).toBe(true)
    expect(isLocalDockerEndpoint('tcp://127.0.0.1:2375')).toBe(true)
    expect(isLocalDockerEndpoint('tcp://[::1]:2375')).toBe(true)
  })

  test('rejects remote and malformed Docker endpoints', () => {
    expect(isLocalDockerEndpoint('ssh://builder.example')).toBe(false)
    expect(isLocalDockerEndpoint('tcp://192.0.2.10:2375')).toBe(false)
    expect(isLocalDockerEndpoint('not-an-endpoint')).toBe(false)
  })
})
