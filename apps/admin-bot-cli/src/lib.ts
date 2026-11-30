import pc from 'picocolors'
import { z } from 'zod/mini'
import type { RegexRule } from '@rctf/admin-bot/src/core/pac'
import type { LogLevel } from '@rctf/admin-bot/src/core/output'

export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err)

export const normalizeCliAliases = (args: string[]): string[] => {
  // citty argument parser does not support `--` aliases, implemented here before parsing
  let parseOptions = true
  return args.map(arg => {
    if (arg === '--') {
      parseOptions = false
      return arg
    }
    if (!parseOptions) {
      return arg
    }
    if (arg === '--gui') {
      return '--headful'
    }
    if (arg === '--no-gui') {
      return '--no-headful'
    }
    return arg
  })
}

export const parseTimeout = (value: string | undefined): number | undefined => {
  if (value === undefined) {
    return undefined
  }

  const timeout = Number(value)
  if (!Number.isSafeInteger(timeout) || timeout < 0) {
    throw new Error('--timeout must be a non-negative integer in milliseconds')
  }
  return timeout
}

export const shouldNormalizeInputRules = (
  args: Record<string, unknown>
): boolean => {
  // citty parses -n as the declared no-normalize option, but --no-normalize as a negated normalize
  return args['no-normalize'] !== true && args.normalize !== false
}

export const validateInput = (
  value: string,
  rule: RegexRule
): string | undefined => {
  if (!value.trim()) {
    return 'This field is required.'
  }
  try {
    if (!new RegExp(rule.pattern, rule.flags).test(value)) {
      return `Does not match the required format (${rule.pattern}).`
    }
  } catch (err) {
    return `The config contains an invalid regular expression: ${errorMessage(err)}`
  }
  return undefined
}

export const collectPositionalInputs = (
  entries: [string, RegexRule][],
  values: string[]
): Record<string, string> => {
  if (values.length > entries.length) {
    throw new Error(
      `Expected at most ${entries.length} input arguments, received ${values.length}.`
    )
  }

  const inputs: Record<string, string> = {}
  for (const [index, value] of values.entries()) {
    const [name, rule] = entries[index]!
    const error = validateInput(value, rule)
    if (error) {
      throw new Error(`Input "${name}": ${error}`)
    }
    inputs[name] = value
  }
  return inputs
}

const logEntrySchema = z.object({
  time: z.number(),
  level: z.enum(['info', 'warn', 'error', 'fatal']),
  prefix: z.string(),
  line: z.string(),
  extra: z.catch(z.record(z.string(), z.unknown()), {}),
})

const parseLogEntry = (raw: string) => {
  try {
    return logEntrySchema.safeParse(JSON.parse(raw)).data
  } catch {
    return undefined
  }
}

const formatTime = (time: number): string => {
  const date = new Date(time)
  const pad = (value: number) => value.toString().padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

const levelColor = (level: LogLevel, text: string): string => {
  if (level === 'error' || level === 'fatal') {
    return pc.red(text)
  }
  if (level === 'warn') {
    return pc.yellow(text)
  }
  return pc.dim(text)
}

const formatExtra = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value)

export const renderLogs = (jsonl: string, verbose = false): string => {
  const lines: string[] = []
  for (const raw of jsonl.split('\n')) {
    if (!raw) {
      continue
    }
    const entry = parseLogEntry(raw)
    if (!entry) {
      lines.push(raw)
      continue
    }
    const { id, ...extra } = entry.extra
    const prefix =
      id === undefined ? entry.prefix : `${formatExtra(id)} ${entry.prefix}`

    lines.push(
      [
        pc.dim(formatTime(entry.time)),
        levelColor(entry.level, entry.level.charAt(0).toUpperCase()),
        pc.cyan(`[${prefix}]`),
        levelColor(entry.level, entry.line),
      ].join(' ')
    )

    if (verbose) {
      for (const [key, value] of Object.entries(extra)) {
        const [first = '', ...continuation] = formatExtra(value).split('\n')
        lines.push(`  ${pc.dim(`${key}:`)} ${pc.dim(first)}`)
        lines.push(
          ...continuation.map(line => `    ${pc.dim(line.trimStart())}`)
        )
      }
    }
  }
  return lines.join('\n')
}
