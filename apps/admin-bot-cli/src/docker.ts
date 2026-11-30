import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import {
  decodeLocalRunnerEvent,
  type LocalInspection,
  type LocalRunnerEvent,
  type LocalRunnerRequest,
  type LocalRunRequest,
  type LocalRunResult,
} from '@rctf/admin-bot/src/local-protocol'
import packageJson from '../package.json' with { type: 'json' }
import { runCommand } from './command'
import {
  dockerDisplayConnectionError,
  prepareDockerDisplay,
} from './docker-display'
import { errorMessage } from './lib'
import { loadCliState, updateCliState } from './state'

const DEFAULT_IMAGE = `ghcr.io/otter-sec/rctf/admin-bot:v${packageJson.version}`
const HOST_NETWORK_CACHE_TTL_MS = 60 * 60 * 1000
const PROBE_REQUEST_TIMEOUT_MS = 3_000
const DOCKER_COMMAND_TIMEOUT_MS = 15_000
const LOCAL_RUNNER = '/app/dist/local-runner.js'

type TerminalEvent = Exclude<LocalRunnerEvent, { type: 'log' }>

const loopbackDockerHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

export const isLocalDockerEndpoint = (endpoint: string): boolean => {
  try {
    const url = new URL(endpoint)
    if (['unix:', 'npipe:', 'fd:'].includes(url.protocol)) {
      return true
    }
    return loopbackDockerHosts.has(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

const dockerEndpoint = async (): Promise<{
  endpoint: string
  source: string
}> => {
  if (process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT) {
    return { endpoint: process.env.DOCKER_HOST, source: 'DOCKER_HOST' }
  }

  const result = await runCommand(
    'docker',
    ['context', 'inspect', '--format', '{{json .}}'],
    { captureStdout: true }
  )
  if (result.exitCode !== 0) {
    throw new Error(
      `Could not inspect the active Docker context: ${result.stderr || 'docker context inspect failed'}`
    )
  }

  const context: { Name?: string; Endpoints?: { docker?: { Host?: string } } } =
    JSON.parse(result.stdout)
  const endpoint = context.Endpoints?.docker?.Host
  if (!endpoint) {
    throw new Error('The active Docker context has no Docker endpoint')
  }
  return {
    endpoint,
    source: context.Name
      ? `Docker context "${context.Name}"`
      : 'The active Docker context',
  }
}

let localDockerEndpoint: Promise<string> | undefined

export const ensureLocalDockerEndpoint = (): Promise<string> => {
  localDockerEndpoint ??= dockerEndpoint().then(({ endpoint, source }) => {
    if (!isLocalDockerEndpoint(endpoint)) {
      throw new Error(
        `${source} uses the non-local endpoint ${endpoint}. The admin-bot CLI requires a local Docker daemon for host networking and bind mounts. Switch to a local Docker context or pass --local.`
      )
    }
    return endpoint
  })
  return localDockerEndpoint
}

const imageExists = async (image: string): Promise<boolean> => {
  try {
    const result = await runCommand('docker', ['image', 'inspect', image])
    return result.exitCode === 0
  } catch (err) {
    throw new Error(`Could not run Docker: ${errorMessage(err)}`)
  }
}

export const ensureDockerImage = async (
  image = process.env.RCTF_ADMIN_BOT_IMAGE ?? DEFAULT_IMAGE
): Promise<string> => {
  if (await imageExists(image)) {
    return image
  }

  const pull = await runCommand('docker', ['pull', image], { inherit: true })
  if (pull.exitCode !== 0 || !(await imageExists(image))) {
    throw new Error(`Could not pull admin-bot image ${image}`)
  }
  return image
}

// avoid re-probing host networking on every run against the same daemon
export const hasFreshHostNetworkSuccess = async (
  dataDir: string,
  endpoint: string
): Promise<boolean> => {
  const { hostNetworkProbe } = await loadCliState(dataDir)
  const now = Date.now()
  return (
    hostNetworkProbe?.endpoint === endpoint &&
    hostNetworkProbe.succeededAt <= now &&
    now - hostNetworkProbe.succeededAt < HOST_NETWORK_CACHE_TTL_MS
  )
}

export const cacheHostNetworkSuccess = (
  dataDir: string,
  endpoint: string
): Promise<void> =>
  updateCliState(dataDir, state => ({
    ...state,
    hostNetworkProbe: { endpoint, succeededAt: Date.now() },
  }))

export interface HostNetworkProbeResult {
  succeeded: boolean
  error?: string
}

const probeScript = `
const response = await fetch(process.env.RCTF_PROBE_URL, {
  signal: AbortSignal.timeout(${PROBE_REQUEST_TIMEOUT_MS}),
})
const body = await response.text()
if (!response.ok || body !== process.env.RCTF_PROBE_TOKEN) {
  process.exit(1)
}
`

const runHostNetworkProbe = async (
  image: string
): Promise<HostNetworkProbeResult> => {
  const token = randomBytes(24).toString('hex')
  const route = `/${token}`
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: request =>
      new URL(request.url).pathname === route
        ? new Response(token)
        : new Response('Not found', { status: 404 }),
  })
  const containerName = `rctf-admin-bot-network-probe-${randomBytes(8).toString('hex')}`

  try {
    const result = await runCommand(
      'docker',
      [
        'run',
        '--name',
        containerName,
        '--network',
        'host',
        '--entrypoint',
        'bun',
        '--env',
        `RCTF_PROBE_URL=http://127.0.0.1:${server.port}${route}`,
        '--env',
        `RCTF_PROBE_TOKEN=${token}`,
        image,
        '-e',
        probeScript,
      ],
      { timeoutMs: DOCKER_COMMAND_TIMEOUT_MS }
    )
    if (result.exitCode === 0) {
      return { succeeded: true }
    }
    return {
      succeeded: false,
      error: result.stderr || `Docker exited with code ${result.exitCode}`,
    }
  } catch (err) {
    return { succeeded: false, error: errorMessage(err) }
  } finally {
    await runCommand('docker', ['rm', '--force', containerName]).catch(
      () => undefined
    )
    await server.stop(true)
  }
}

export const probeHostNetworking = async (
  image: string,
  dataDir: string
): Promise<HostNetworkProbeResult> => {
  const endpoint = await ensureLocalDockerEndpoint()
  if (await hasFreshHostNetworkSuccess(dataDir, endpoint)) {
    return { succeeded: true }
  }

  const result = await runHostNetworkProbe(image)
  if (result.succeeded) {
    await cacheHostNetworkSuccess(dataDir, endpoint).catch(() => undefined)
  }
  return result
}

const sandboxArguments = [
  '--network',
  'host',
  '--read-only',
  '--security-opt',
  'no-new-privileges:true',
  '--cap-drop',
  'ALL',
]

export const probeDockerDisplay = async (image: string): Promise<void> => {
  await ensureLocalDockerEndpoint()
  const display = await prepareDockerDisplay()
  try {
    const result = await runCommand(
      'docker',
      [
        'run',
        '--rm',
        ...sandboxArguments,
        ...display.args,
        '--entrypoint',
        '/usr/bin/timeout',
        image,
        '3s',
        '/usr/bin/xdpyinfo',
      ],
      { timeoutMs: DOCKER_COMMAND_TIMEOUT_MS }
    )
    if (result.exitCode !== 0) {
      throw new Error(
        dockerDisplayConnectionError(display.display, result.stderr)
      )
    }
  } finally {
    await display.cleanup()
  }
}

const BROWSER_CACHE_MOUNT =
  'type=volume,src=rctf-admin-bot-browser-cache,dst=/data/browser-cache'

// challenge code must never get a writable cache, later runs would launch its binaries
export const browserCacheArguments = (action: LocalRunnerRequest['action']) => {
  switch (action) {
    case 'inspect':
      return []
    case 'install':
      return ['--mount', BROWSER_CACHE_MOUNT]
    case 'run':
      return ['--mount', `${BROWSER_CACHE_MOUNT},readonly`]
  }
}

// mirrors the production admin-bot container limits
const localRunnerArguments = (
  image: string,
  containerName: string,
  extraArguments: string[]
): string[] => [
  'run',
  '--rm',
  '--name',
  containerName,
  '--interactive',
  ...sandboxArguments,
  '--shm-size',
  '512m',
  '--tmpfs',
  '/tmp:size=512m,mode=1777',
  '--tmpfs',
  '/var/cache/fontconfig:size=64m,mode=1777',
  '--cpus',
  '2',
  '--memory',
  '3g',
  '--pids-limit',
  '1024',
  '--env',
  'LOG_LEVEL=silent',
  ...extraArguments,
  image,
  'bun',
  LOCAL_RUNNER,
]

const registerContainerCleanup = (
  child: ChildProcess,
  containerName: string
): (() => void) => {
  let removed = false
  const remove = (signal?: NodeJS.Signals) => {
    if (removed) {
      return
    }
    removed = true

    const result = spawnSync('docker', ['rm', '--force', containerName], {
      stdio: 'ignore',
      timeout: DOCKER_COMMAND_TIMEOUT_MS,
      windowsHide: true,
    })
    if (result.status !== 0 && signal) {
      child.kill(signal)
    }
  }
  const onSignal = (signal: NodeJS.Signals) => remove(signal)
  const onExit = () => remove()

  // clack's spinner exits on Ctrl+C in raw mode, live runs get SIGINT
  process.prependListener('SIGINT', onSignal)
  process.prependListener('SIGTERM', onSignal)
  process.prependListener('exit', onExit)

  return () => {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    process.off('exit', onExit)
  }
}

const runProtocolRequest = async (
  image: string,
  request: LocalRunnerRequest,
  onLine?: (line: string) => void
): Promise<{ event?: TerminalEvent; exitCode: number; stderr: string }> => {
  const needsDisplay =
    request.action === 'run' && request.options.headless === false
  if (needsDisplay) {
    await ensureLocalDockerEndpoint()
  }
  const display = needsDisplay ? await prepareDockerDisplay() : undefined
  const containerName = `rctf-admin-bot-run-${randomBytes(8).toString('hex')}`

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(
        'docker',
        localRunnerArguments(image, containerName, [
          ...browserCacheArguments(request.action),
          ...(display?.args ?? []),
        ]),
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      )
      const removeCleanupHandlers = registerContainerCleanup(
        child,
        containerName
      )
      let event: TerminalEvent | undefined
      let stderr = ''
      let parseError: Error | undefined
      let stdinError: Error | undefined

      child.stderr.setEncoding('utf8').on('data', chunk => {
        stderr += chunk
      })
      child.stdin.once('error', err => {
        stdinError = err
      })

      const lines = createInterface({ input: child.stdout })
      lines.on('line', line => {
        if (!line || parseError) {
          return
        }
        let parsed: LocalRunnerEvent | undefined
        try {
          parsed = decodeLocalRunnerEvent(line)
        } catch (err) {
          parseError = new Error(
            `Invalid response from local runner: ${errorMessage(err)}`
          )
          return
        }
        if (!parsed) {
          stderr += `${line}\n`
        } else if (parsed.type === 'log') {
          onLine?.(parsed.line)
        } else {
          event = parsed
        }
      })

      child.once('error', err => {
        removeCleanupHandlers()
        reject(err)
      })
      child.once('close', code => {
        removeCleanupHandlers()
        lines.close()
        if (parseError) {
          reject(parseError)
          return
        }
        // the stdin error can arrive after close
        if (stdinError || !child.stdin.writableFinished) {
          stderr += `\nFailed to write local runner request${stdinError ? `: ${stdinError.message}` : ''}`
        }
        resolve({ event, exitCode: code ?? 1, stderr: stderr.trim() })
      })
      child.stdin.end(JSON.stringify(request))
    })
  } finally {
    await display?.cleanup()
  }
}

const missingEventError = (
  expected: TerminalEvent['type'],
  stderr: string
): Error => {
  const message = `The admin-bot image did not return the expected ${expected} event.`
  return new Error(
    stderr ? `${message}\n\nLocal runner output:\n${stderr}` : message
  )
}

export const inspectInDocker = async (
  image: string,
  source: string
): Promise<LocalInspection> => {
  const response = await runProtocolRequest(image, {
    action: 'inspect',
    source,
  })
  if (response.event?.type === 'error') {
    throw new Error(response.event.message)
  }
  if (response.event?.type !== 'inspection' || response.exitCode !== 0) {
    throw missingEventError('inspection', response.stderr)
  }
  return response.event.inspection
}

export const installInDocker = async (
  image: string,
  inspection: LocalInspection
): Promise<string> => {
  const response = await runProtocolRequest(image, {
    action: 'install',
    browser: inspection.browser,
    browserVersion: inspection.browserVersion,
  })
  if (response.event?.type === 'installed' && response.exitCode === 0) {
    return response.event.buildId
  }

  // images built before the install step reject the request
  const cause =
    response.event?.type === 'error'
      ? response.event.message
      : missingEventError('installed', response.stderr).message
  throw new Error(
    `Could not install ${inspection.browser} with ${image}: ${cause}\n\nIf this image is older than the CLI, run "docker pull ${image}" or rebuild it.`
  )
}

export const runInDocker = async (
  image: string,
  request: LocalRunRequest,
  onLine?: (line: string) => void
): Promise<LocalRunResult> => {
  const response = await runProtocolRequest(image, request, onLine)
  if (response.event?.type === 'error') {
    throw new Error(response.event.message)
  }
  if (response.event?.type !== 'result') {
    throw missingEventError('result', response.stderr)
  }
  return response.event
}
