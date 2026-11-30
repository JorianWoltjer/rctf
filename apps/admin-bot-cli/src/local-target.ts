import { dirname, resolve } from 'node:path'
import {
  RegExpParser,
  visitRegExpAST,
  type AST,
} from '@eslint-community/regexpp'
import type { RegexRule } from '@rctf/admin-bot/src/core/pac'
import type { JobMetadata } from '@rctf/admin-bot/src/types'
import { runCommand } from './command'
import { errorMessage } from './lib'

export interface LocalTarget {
  url: string
  service?: string
  containerPort?: number
}

interface UrlOriginRange {
  start: number
  separatorStart: number
  authorityStart: number
  end: number
}

interface ComposeConfig {
  services?: Record<
    string,
    {
      ports?: {
        target?: number
        published?: string
        host_ip?: string
        protocol?: string
        app_protocol?: string
      }[]
    }
  >
}

const parsePortNumber = (value: unknown): number | undefined => {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : undefined
}

const connectableHost = (host: string | undefined): string => {
  if (!host || host === '0.0.0.0' || host === '::') {
    return 'localhost'
  }
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

export const normalizeLocalTarget = (value: string): LocalTarget => {
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Local target must use http:// or https://')
  }
  url.hash = ''
  return { url: url.href }
}

export const composeTargets = (config: ComposeConfig): LocalTarget[] => {
  const targets: LocalTarget[] = []
  for (const [service, { ports = [] }] of Object.entries(
    config.services ?? {}
  )) {
    for (const port of ports) {
      const published = parsePortNumber(port.published)
      if (!published || (port.protocol ?? 'tcp') !== 'tcp') {
        continue
      }
      const host = connectableHost(port.host_ip)
      const scheme = port.app_protocol === 'https' ? 'https' : 'http'
      targets.push({
        url: `${scheme}://${host.includes(':') ? `[${host}]` : host}:${published}/`,
        service,
        containerPort: port.target,
      })
    }
  }
  return targets
}

const COMPOSE_TIMEOUT_MS = 15_000

const readComposeConfig = async (cwd: string): Promise<ComposeConfig> => {
  const result = await runCommand(
    'docker',
    ['compose', 'config', '--format', 'json'],
    { captureStdout: true, cwd, timeoutMs: COMPOSE_TIMEOUT_MS }
  )

  if (result.exitCode !== 0) {
    throw new Error(result.stderr || `Exited with code ${result.exitCode}`)
  }
  return JSON.parse(result.stdout)
}

export const discoverLocalTargets = async (
  configPath: string,
  reportError?: (message: string) => void
): Promise<LocalTarget[]> => {
  const targets = new Map<string, LocalTarget>()
  for (const cwd of new Set([dirname(resolve(configPath)), process.cwd()])) {
    let config: ComposeConfig
    try {
      config = await readComposeConfig(cwd)
    } catch (err) {
      reportError?.(
        `Docker Compose config failed in ${cwd}:\n${errorMessage(err)}`
      )
      continue
    }
    for (const target of composeTargets(config)) {
      if (!targets.has(target.url)) {
        targets.set(target.url, target)
      }
    }
  }
  return [...targets.values()]
}

// Convert input URL regexes to support arbitrary origin locally
const regexParser = new RegExpParser()
const URL_DELIMITER_CHARACTERS = ['/', '?', '#', '\\']
const URL_DELIMITERS = new Set(
  URL_DELIMITER_CHARACTERS.map(character => character.codePointAt(0)!)
)
// the boundary lookahead stops backtracking into the authority, so path lookaheads still see the path
const ANY_ORIGIN = '[^\\/?#\\\\]+(?=[\\/?#\\\\]|$)'

const isCharacter = (
  element: AST.Element | AST.QuantifiableElement,
  expected: string
): boolean =>
  element.type === 'Character' &&
  String.fromCodePoint(element.value).toLowerCase() === expected

const matchesOptionalS = (element: AST.Element): boolean =>
  element.type === 'Quantifier' &&
  element.min === 0 &&
  element.max === 1 &&
  isCharacter(element.element, 's')

const startsWithUrlDelimiter = (
  element: AST.Element | AST.QuantifiableElement
): boolean => {
  if (element.type === 'Character') {
    return URL_DELIMITERS.has(element.value)
  }
  if (element.type === 'CharacterClass' && !element.negate) {
    return (
      element.elements.length > 0 &&
      element.elements.every(
        child => child.type === 'Character' && URL_DELIMITERS.has(child.value)
      )
    )
  }
  if (element.type === 'Quantifier') {
    return startsWithUrlDelimiter(element.element)
  }
  if (
    element.type !== 'Group' &&
    element.type !== 'CapturingGroup' &&
    !(element.type === 'Assertion' && element.kind === 'lookahead')
  ) {
    return false
  }

  let hasDelimiter = false
  for (const alternative of element.alternatives) {
    const first = alternative.elements[0]
    if (!first) {
      continue
    }
    if (!startsWithUrlDelimiter(first)) {
      return false
    }
    hasDelimiter = true
  }
  return hasDelimiter
}

const containsExplicitUrlDelimiter = (
  element: AST.Element,
  flags?: string
): boolean => {
  let result = false
  const syntaxFlags = flags?.replaceAll(/[dgy]/g, '')
  const matchesDelimiter = (raw: string): boolean => {
    try {
      const expression = new RegExp(`^(?:${raw})$`, syntaxFlags)
      return URL_DELIMITER_CHARACTERS.some(value => expression.test(value))
    } catch {
      return true
    }
  }

  visitRegExpAST(element, {
    onCharacterEnter: character => {
      if (
        (character.parent.type === 'Alternative' ||
          character.parent.type === 'Quantifier') &&
        URL_DELIMITERS.has(character.value)
      ) {
        result = true
      }
    },
    onCharacterClassEnter: characterClass => {
      if (!characterClass.negate && matchesDelimiter(characterClass.raw)) {
        result = true
      }
    },
    onExpressionCharacterClassEnter: characterClass => {
      if (!characterClass.negate && matchesDelimiter(characterClass.raw)) {
        result = true
      }
    },
  })
  return result
}

const isUnrestrictedSuffix = (elements: AST.Element[]): boolean => {
  const consuming = elements.filter(
    element => element.type !== 'Assertion' || element.kind !== 'end'
  )
  const [element] = consuming
  return (
    consuming.length === 1 &&
    element?.type === 'Quantifier' &&
    element.min === 0 &&
    element.max === Infinity &&
    element.element.type === 'CharacterSet' &&
    element.element.kind === 'any'
  )
}

const findUrlOrigin = (
  alternative: AST.Alternative,
  flags?: string
): UrlOriginRange | undefined => {
  const { elements } = alternative
  let index =
    elements[0]?.type === 'Assertion' && elements[0].kind === 'start' ? 1 : 0
  const start = elements[index]?.start
  if (start === undefined) {
    return undefined
  }

  for (const character of ['h', 't', 't', 'p']) {
    const element = elements[index]
    if (!element || !isCharacter(element, character)) {
      return undefined
    }
    index++
  }
  const secure = elements[index]
  if (secure && isCharacter(secure, 's')) {
    index++
  } else if (secure && matchesOptionalS(secure)) {
    index++
  }

  const separatorStart = elements[index]?.start
  if (separatorStart === undefined) {
    return undefined
  }
  for (const character of [':', '/', '/']) {
    const element = elements[index]
    if (!element || !isCharacter(element, character)) {
      return undefined
    }
    index++
  }
  const authorityStart = elements[index - 1]?.end
  if (authorityStart === undefined) {
    return undefined
  }
  const authorityElements = elements.slice(index)

  // `https?://.*` already has no path restriction. Keep the wildcard as the
  // suffix while still requiring a non-empty, syntactically bounded origin.
  if (isUnrestrictedSuffix(authorityElements)) {
    const [suffix] = authorityElements
    if (!suffix) {
      return undefined
    }
    return {
      start,
      separatorStart,
      authorityStart,
      end: suffix.start,
    }
  }

  let hasAuthority = false
  for (const element of authorityElements) {
    if (element.type === 'Assertion' && element.kind === 'end') {
      return hasAuthority
        ? { start, separatorStart, authorityStart, end: element.start }
        : undefined
    }
    if (startsWithUrlDelimiter(element)) {
      return hasAuthority
        ? { start, separatorStart, authorityStart, end: element.start }
        : undefined
    }
    if (containsExplicitUrlDelimiter(element, flags)) {
      return undefined
    }
    if (element.type !== 'Assertion') {
      hasAuthority = true
    }
  }

  return hasAuthority
    ? { start, separatorStart, authorityStart, end: alternative.end }
    : undefined
}

const findUrlOrigins = (
  pattern: AST.Pattern,
  flags?: string
): UrlOriginRange[] | undefined => {
  const findInAlternative = (
    alternative: AST.Alternative
  ): UrlOriginRange[] | undefined => {
    const origin = findUrlOrigin(alternative, flags)
    if (origin) {
      return [origin]
    }

    const elements = alternative.elements
    const index =
      elements[0]?.type === 'Assertion' && elements[0].kind === 'start' ? 1 : 0
    const first = elements[index]
    if (first?.type !== 'Group' && first?.type !== 'CapturingGroup') {
      return undefined
    }

    const next = elements[index + 1]
    if (
      next &&
      !(next.type === 'Assertion' && next.kind === 'end') &&
      !startsWithUrlDelimiter(next)
    ) {
      return undefined
    }

    const origins: UrlOriginRange[] = []
    for (const nestedAlternative of first.alternatives) {
      const nested = findInAlternative(nestedAlternative)
      if (!nested) {
        return undefined
      }
      origins.push(...nested)
    }
    return origins
  }

  const origins: UrlOriginRange[] = []
  for (const alternative of pattern.alternatives) {
    const nested = findInAlternative(alternative)
    if (!nested) {
      return undefined
    }
    origins.push(...nested)
  }
  return origins
}

export const localizePublicUrlRule = (rule: RegexRule): RegexRule => {
  let ast: AST.Pattern
  try {
    new RegExp(rule.pattern, rule.flags)
    ast = regexParser.parsePattern(rule.pattern, 0, rule.pattern.length, {
      unicode: rule.flags?.includes('u'),
      unicodeSets: rule.flags?.includes('v'),
    })
  } catch {
    return rule
  }

  const origins = findUrlOrigins(ast, rule.flags)
  if (!origins?.length) {
    return rule
  }

  const isRemoved = (node: AST.Node): boolean =>
    origins.some(origin => node.start >= origin.start && node.end <= origin.end)
  const removedCaptureCounts = new Map<UrlOriginRange, number>()
  let referencedOriginCapture = false
  let hasSurvivingNumericBackreference = false
  visitRegExpAST(ast, {
    onBackreferenceEnter: reference => {
      if (!isRemoved(reference) && typeof reference.ref === 'number') {
        hasSurvivingNumericBackreference = true
      }
    },
    onCapturingGroupEnter: capture => {
      const origin = origins.find(
        candidate =>
          capture.start >= candidate.start && capture.end <= candidate.end
      )
      if (origin) {
        removedCaptureCounts.set(
          origin,
          (removedCaptureCounts.get(origin) ?? 0) + 1
        )
        if (capture.references.some(reference => !isRemoved(reference))) {
          referencedOriginCapture = true
        }
      }
    },
  })
  // A path backreference to an origin capture cannot retain its meaning once
  // that origin is made arbitrary.
  if (referencedOriginCapture) {
    return rule
  }

  let pattern = rule.pattern
  for (const origin of origins.sort((a, b) => b.start - a.start)) {
    const separators = rule.pattern.slice(
      origin.separatorStart,
      origin.authorityStart
    )
    const captureSlots = hasSurvivingNumericBackreference
      ? '()'.repeat(removedCaptureCounts.get(origin) ?? 0)
      : ''
    pattern = `${pattern.slice(0, origin.start)}https?${separators}${ANY_ORIGIN}${captureSlots}${pattern.slice(origin.end)}`
  }
  try {
    new RegExp(pattern, rule.flags)
  } catch {
    return rule
  }

  return {
    ...rule,
    pattern,
  }
}

export const localTargetToInstance = (
  target: LocalTarget
): JobMetadata['instancerInstances'][number] => {
  const url = new URL(target.url)
  const https = url.protocol === 'https:'
  return {
    type: https ? 'https' : 'http',
    host: url.hostname,
    port: parsePortNumber(url.port) ?? (https ? 443 : 80),
    title: target.service,
  }
}
