import { describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// each test starts a CLI process, which is slow on Windows runners
const SUBPROCESS_TIMEOUT_MS = 30_000

describe('CLI noninteractive inputs', () => {
  test(
    'fails when required positional inputs are missing',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'rctf-admin-bot-cli-'))
      const configPath = join(directory, 'bot.ts')
      await writeFile(
        configPath,
        `
        const { Challenge } = require('../types')
        export const challenge = new Challenge({
          timeoutMilliseconds: 5000,
          inputs: {
            url: { pattern: '^https?://' },
            token: { pattern: '.+' },
          },
          handler: async () => {},
        })
      `
      )

      try {
        const child = Bun.spawn(
          [process.execPath, 'src/cli.ts', '--local', configPath],
          {
            cwd: join(import.meta.dir, '../../../apps/admin-bot-cli'),
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
          }
        )
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])

        expect(exitCode).toBe(1)
        expect(`${stdout}\n${stderr}`).toContain(
          'Missing required input arguments: url, token'
        )
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
    SUBPROCESS_TIMEOUT_MS
  )
})

describe('CLI noninteractive targets', () => {
  test(
    'explains why Compose discovery found no target',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'rctf-admin-bot-cli-'))
      const configPath = join(directory, 'bot.ts')
      await writeFile(
        configPath,
        `
        const { Challenge } = require('../types')
        export const challenge = new Challenge({
          timeoutMilliseconds: 5000,
          requireInstancerInstancesRunning: true,
          inputs: {},
          handler: async () => {},
        })
      `
      )
      // a failing stand-in keeps the test independent of the runner's Docker install
      const bin = join(directory, 'bin')
      await mkdir(bin)
      const [name, script] =
        process.platform === 'win32'
          ? ['docker.cmd', '@echo fake compose failure 1>&2\r\n@exit /b 1\r\n']
          : ['docker', '#!/bin/sh\necho fake compose failure >&2\nexit 1\n']
      await writeFile(join(bin, name), script)
      await chmod(join(bin, name), 0o755)

      try {
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, '../../../apps/admin-bot-cli/src/cli.ts'),
            '--local',
            configPath,
          ],
          {
            cwd: directory,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            env: { ...process.env, PATH: bin },
          }
        )
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        const output = `${stdout}\n${stderr}`

        expect(exitCode).toBe(1)
        expect(output).toContain('No local target was discovered')
        expect(output).toContain(`Docker Compose config failed in ${directory}`)
        expect(output).toContain('fake compose failure')
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
    SUBPROCESS_TIMEOUT_MS
  )
})
