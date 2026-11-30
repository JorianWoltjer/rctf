import type { RegexRule } from './core/pac'
import type { SubmissionOverrides } from './core/runner'
import type { JobMetadata } from './types'

export interface LocalInspection {
  inputs: Record<string, RegexRule>
  timeoutMilliseconds: number
  requireInstancerInstancesRunning: boolean
  hasDomainRestrictions: boolean
  browser: 'chrome' | 'firefox'
}

export interface LocalInspectRequest {
  action: 'inspect'
  source: string
}

export interface LocalRunRequest {
  action: 'run'
  source: string
  inputs: Record<string, string>
  job: Omit<JobMetadata, 'submittedAt'> & { submittedAt: string }
  options: SubmissionOverrides & { live: boolean }
}

export type LocalRunnerRequest = LocalInspectRequest | LocalRunRequest

export interface LocalRunResult {
  succeeded: boolean
  logs: string
}

export type LocalRunnerEvent =
  | { type: 'inspection'; inspection: LocalInspection }
  | { type: 'log'; line: string }
  | ({ type: 'result' } & LocalRunResult)
  | { type: 'error'; message: string }

const EVENT_PREFIX = '@@rctf-admin-bot-event:'

export const encodeLocalRunnerEvent = (event: LocalRunnerEvent): string =>
  `${EVENT_PREFIX}${JSON.stringify(event)}`

// lines without the prefix are challenge stdout
export const decodeLocalRunnerEvent = (
  line: string
): LocalRunnerEvent | undefined => {
  if (!line.startsWith(EVENT_PREFIX)) {
    return undefined
  }
  return JSON.parse(line.slice(EVENT_PREFIX.length))
}
