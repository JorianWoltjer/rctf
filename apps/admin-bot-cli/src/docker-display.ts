import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseDisplay, type ParsedDisplay } from 'x11'
import { errorMessage } from './lib'

const CONTAINER_XAUTHORITY = '/tmp/rctf-admin-bot.Xauthority'

const mount = (source: string, destination = source): string[] => [
  '--mount',
  `type=bind,src=${source},dst=${destination},readonly`,
]

const parseX11Display = (display: string): ParsedDisplay => {
  try {
    return parseDisplay(display)
  } catch (err) {
    throw new Error(
      `Invalid DISPLAY ${JSON.stringify(display)}: ${errorMessage(err)}`
    )
  }
}

const isLocalX11Display = (display: ParsedDisplay): boolean =>
  display.protocol === 'unix' ||
  display.protocol === 'local' ||
  (display.protocol === '' && (display.host === '' || display.host === 'unix'))

const isLoopbackX11Host = (host: string): boolean =>
  ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.toLowerCase())

const isWslg = (display: ParsedDisplay): boolean =>
  isLocalX11Display(display) &&
  existsSync('/mnt/wslg') &&
  existsSync('/tmp/.X11-unix')

// Docker Desktop containers reach host X servers through host.docker.internal
const dockerDesktopDisplay = (fallback: string): string => {
  const display = process.env.DISPLAY
  if (!display) {
    return `host.docker.internal:${fallback}`
  }
  const parsed = parseX11Display(display)
  if (
    isLocalX11Display(parsed) ||
    isLoopbackX11Host(parsed.host) ||
    parsed.host.startsWith('/')
  ) {
    const screen =
      typeof parsed.screenNum === 'string' ? `.${parsed.screenNum}` : ''
    return `host.docker.internal:${parsed.displayNum}${screen}`
  }
  return display
}

const linuxDisplayArguments = (
  display: string,
  xauthorityPath?: string
): string[] => {
  const parsed = parseX11Display(display)
  const isLocal = isLocalX11Display(parsed)
  if (isWslg(parsed)) {
    return [...mount('/tmp/.X11-unix'), '--env', `DISPLAY=${display}`]
  }
  if (isLocal && !existsSync('/tmp/.X11-unix')) {
    throw new Error(
      'Docker --headful cannot find the local X11 socket. Enable WSLg, configure a TCP X server, or pass --local.'
    )
  }
  return [
    ...(isLocal ? mount('/tmp/.X11-unix') : []),
    '--env',
    `DISPLAY=${display}`,
    ...(xauthorityPath
      ? [
          ...mount(xauthorityPath, CONTAINER_XAUTHORITY),
          '--env',
          `XAUTHORITY=${CONTAINER_XAUTHORITY}`,
        ]
      : []),
  ]
}

// keep only the display's cookies, with a wildcard family so they match inside the container
export const displayXauthority = (
  contents: Buffer,
  displayNumber: string
): Buffer => {
  const expected = Buffer.from(displayNumber)
  const records: Buffer[] = []
  let offset = 0

  const advance = (length: number) => {
    if (offset + length > contents.length) {
      throw new Error('Invalid Xauthority file')
    }
    offset += length
  }

  while (offset < contents.length) {
    const recordStart = offset
    advance(2)

    let number: Buffer | undefined
    for (let field = 0; field < 4; field++) {
      advance(2)
      const length = contents.readUInt16BE(offset - 2)
      advance(length)
      if (field === 1) {
        number = contents.subarray(offset - length, offset)
      }
    }

    if (number?.equals(expected)) {
      const record = Buffer.from(contents.subarray(recordStart, offset))
      record.writeUInt16BE(0xffff, 0)
      records.push(record)
    }
  }

  return Buffer.concat(records)
}

export interface DockerDisplay {
  args: string[]
  display: string
  cleanup: () => Promise<void>
}

const prepareLinuxDisplay = async (): Promise<DockerDisplay> => {
  const display = process.env.DISPLAY
  if (!display) {
    throw new Error(
      'Docker --headful requires DISPLAY. Start an X11 session, set DISPLAY to a TCP X server, or pass --local.'
    )
  }

  const parsed = parseX11Display(display)
  const source = process.env.XAUTHORITY ?? join(homedir(), '.Xauthority')
  if (isWslg(parsed) || !existsSync(source)) {
    return {
      args: linuxDisplayArguments(display),
      display,
      cleanup: async () => {},
    }
  }

  const tmpDir = await mkdtemp(join(tmpdir(), 'rctf-admin-bot-xauthority-'))
  const cleanup = () => rm(tmpDir, { recursive: true, force: true })
  try {
    const xauthorityPath = join(tmpDir, 'Xauthority')
    await writeFile(
      xauthorityPath,
      displayXauthority(await readFile(source), parsed.displayNum),
      { mode: 0o644 }
    )
    // umask may strip the bit the container user needs
    await chmod(xauthorityPath, 0o644)
    return {
      args: linuxDisplayArguments(display, xauthorityPath),
      display,
      cleanup,
    }
  } catch (err) {
    await cleanup()
    throw err
  }
}

export const prepareDockerDisplay = async (): Promise<DockerDisplay> => {
  if (process.platform === 'linux') {
    return await prepareLinuxDisplay()
  }
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    throw new Error(
      `Docker --headful is not supported on ${process.platform}; pass --local instead.`
    )
  }

  const display = dockerDesktopDisplay(
    process.platform === 'darwin' ? '0' : '0.0'
  )
  return {
    args: ['--env', `DISPLAY=${display}`],
    display,
    cleanup: async () => {},
  }
}

export const dockerDisplayConnectionError = (
  display: string,
  probeOutput: string
): string => {
  let message: string
  if (process.platform === 'win32') {
    message = `No X server is reachable from Docker at ${display}. Start VcXsrv, GWSL, or X410 with TCP connections enabled and allow it through Windows Firewall. Set DISPLAY if it uses another display, or pass --local.`
  } else if (
    process.platform === 'darwin' &&
    display.startsWith('host.docker.internal:')
  ) {
    message = `XQuartz is not reachable from Docker at ${display}. Start XQuartz, enable "Allow connections from network clients", and run "/opt/X11/bin/xhost +localhost".`
  } else {
    const parsed = parseX11Display(display)
    if (isWslg(parsed)) {
      message = `The WSLg display ${display} is not reachable from Docker. Enable Docker Desktop integration for this WSL distribution, or pass --local.`
    } else if (isLocalX11Display(parsed)) {
      message = `The X11 display ${display} is not reachable from Docker. Check DISPLAY and Xauthority access, or pass --local.`
    } else {
      message = `The X server ${display} is not reachable from Docker. Check its address, access controls, and firewall, or pass --local.`
    }
  }

  return probeOutput
    ? `${message}\n\nDisplay probe output:\n${probeOutput}`
    : message
}
