import { BrowserManager } from './browser/manager'
import { ChallengeLoader } from './core/loader'
import { BufferedOutputHandler } from './core/output'
import { handleSubmission } from './core/runner'
import type { ResolvedChallengeConfig } from './types'
import {
  encodeLocalRunnerEvent,
  type LocalInspection,
  type LocalRunnerEvent,
  type LocalRunnerRequest,
  type LocalRunRequest,
  type LocalRunResult,
} from './local-protocol'

const loadChallenge = async (loader: ChallengeLoader, source: string) => {
  const challenge = await loader.loadChallenge(source)
  if (typeof challenge === 'string') {
    throw new Error(challenge)
  }
  return challenge
}

const hasDomainRestrictions = (config: ResolvedChallengeConfig): boolean =>
  [config.restrictDomains?.host, config.restrictDomains?.url].some(
    rules => (rules?.disallowRegex?.length ?? 0) > 0
  )

export const inspectLocalChallenge = async (
  source: string
): Promise<LocalInspection> => {
  const { config } = await loadChallenge(new ChallengeLoader(), source)
  return {
    inputs: config.inputs,
    timeoutMilliseconds: config.timeoutMilliseconds,
    requireInstancerInstancesRunning:
      config.requireInstancerInstancesRunning === true,
    hasDomainRestrictions: hasDomainRestrictions(config),
    browser: config.browser ?? 'chrome',
    browserVersion: config.browserVersion,
  }
}

export const runLocalChallenge = async (
  request: LocalRunRequest,
  onLine?: (line: string) => void,
  browserCacheDir = process.env.BROWSER_CACHE_DIR
): Promise<LocalRunResult> => {
  const loader = new ChallengeLoader()
  const challenge = await loadChallenge(loader, request.source)
  loader.register(
    request.job.challengeId,
    request.job.configRevision,
    challenge
  )

  const output = new BufferedOutputHandler(
    challenge.config.maxLogLines,
    challenge.config.maxLogValueChars,
    request.options.live ? onLine : undefined
  )

  let succeeded = false
  try {
    await handleSubmission(
      loader,
      new BrowserManager(browserCacheDir),
      { ...request.job, submittedAt: new Date(request.job.submittedAt) },
      request.inputs,
      output,
      request.options
    )
    output.info('admin-bot', 'finished visiting')
    succeeded = true
  } catch (err) {
    if (err instanceof Error && err.message === 'timeout') {
      output.fatal('admin-bot', 'timed out')
    } else {
      output.fatal('admin-bot', 'local admin-bot run failed', {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    }
  } finally {
    output.close()
  }

  return { succeeded, logs: output.getOutput() }
}

const emit = (event: LocalRunnerEvent): void => {
  // leading newline in case challenge code left an unterminated line
  process.stdout.write(`\n${encodeLocalRunnerEvent(event)}\n`)
}

const handle = async (request: LocalRunnerRequest): Promise<boolean> => {
  if (request.action === 'inspect') {
    emit({
      type: 'inspection',
      inspection: await inspectLocalChallenge(request.source),
    })
    return true
  }
  if (request.action === 'install') {
    await new BrowserManager(process.env.BROWSER_CACHE_DIR).getBrowserPath({
      browser: request.browser,
      version: request.browserVersion,
    })
    emit({ type: 'installed' })
    return true
  }

  const result = await runLocalChallenge(request, line =>
    emit({ type: 'log', line })
  )
  emit({ type: 'result', ...result })
  return result.succeeded
}

const main = async (): Promise<void> => {
  let succeeded = false
  try {
    succeeded = await handle(JSON.parse(await Bun.stdin.text()))
  } catch (err) {
    emit({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    })
  }
  // challenge timers can outlive a timed out handler, exit once stdout drains
  process.stdout.write('', () => process.exit(succeeded ? 0 : 1))
}

if (import.meta.main) {
  await main()
}
