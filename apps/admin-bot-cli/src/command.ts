import { spawn } from 'node:child_process'

export interface CommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export const runCommand = (
  command: string,
  args: string[],
  options: {
    captureStdout?: boolean
    cwd?: string
    inherit?: boolean
    timeoutMs?: number
  } = {}
): Promise<CommandResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: options.inherit
        ? 'inherit'
        : ['ignore', options.captureStdout ? 'pipe' : 'ignore', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      stdout += chunk
    })
    child.stderr?.setEncoding('utf8').on('data', chunk => {
      stderr += chunk
    })

    const timer = options.timeoutMs
      ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs)
      : undefined

    child.once('error', err => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', code => {
      clearTimeout(timer)
      resolve({
        exitCode: code ?? 1,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      })
    })
  })
