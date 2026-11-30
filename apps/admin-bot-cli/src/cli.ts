#!/usr/bin/env bun

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  cancel,
  intro,
  isCancel,
  log,
  outro,
  select,
  spinner,
} from '@clack/prompts'
import type { RegexRule } from '@rctf/admin-bot/src/core/pac'
import type {
  LocalInspection,
  LocalRunRequest,
  LocalRunResult,
} from '@rctf/admin-bot/src/local-protocol'
import { defineCommand, runMain, type ArgsDef, type ParsedArgs } from 'citty'
import envPaths from 'env-paths'
import pc from 'picocolors'
import {
  ensureDockerImage,
  ensureLocalDockerEndpoint,
  inspectInDocker,
  installInDocker,
  probeDockerDisplay,
  probeHostNetworking,
  runInDocker,
} from './docker'
import { mergeInputHistory } from './history'
import { historyText } from './history-prompt'
import {
  collectPositionalInputs,
  errorMessage,
  normalizeCliAliases,
  parseTimeout,
  renderLogs,
  shouldNormalizeInputRules,
  validateInput,
} from './lib'
import {
  discoverLocalTargets,
  localTargetToInstance,
  localizePublicUrlRule,
  normalizeLocalTarget,
  type LocalTarget,
} from './local-target'
import { loadCliState, updateCliState, type InputHistory } from './state'

process.env.LOG_LEVEL = 'silent'

const DEFAULT_FLAG = 'rctf{local_test_flag}'

const args = {
  config: {
    type: 'positional',
    required: true,
    description: 'Downloaded admin bot config file',
  },
  'inputs...': {
    type: 'positional',
    required: false,
    description: 'Participant inputs in config order',
  },
  headful: {
    type: 'boolean',
    alias: 'g',
    default: false,
    description: 'Make the browser window GUI visible (alias: --gui)',
  },
  local: {
    type: 'boolean',
    alias: 'L',
    default: false,
    description: 'Run browser locally instead of through Docker',
  },
  live: {
    type: 'boolean',
    alias: 'l',
    default: false,
    description: 'Print browser logs as they arrive',
  },
  show: {
    type: 'boolean',
    alias: 's',
    default: false,
    description: 'Force enable all browser log hooks',
  },
  'restrict-domains': {
    type: 'boolean',
    alias: 'r',
    default: false,
    description: 'Enforce configured domain restrictions on local targets',
  },
  timeout: {
    type: 'string',
    alias: 't',
    description:
      'Override the config run timeout in milliseconds (0 for unlimited)',
  },
  target: {
    type: 'string',
    alias: 'T',
    description: 'Set the local target if Docker Compose cannot discover it',
  },
  verbose: {
    type: 'boolean',
    alias: 'v',
    default: false,
    description: 'Show extra log details and non-fatal errors',
  },
  'no-normalize': {
    type: 'boolean',
    alias: 'n',
    default: false,
    description: 'Disable input RegEx conversion to localhost',
  },
} as const satisfies ArgsDef

type Args = ParsedArgs<typeof args>

interface Runner {
  inspect: (source: string) => Promise<LocalInspection>
  install: (inspection: LocalInspection) => Promise<string | undefined>
  run: (
    request: LocalRunRequest,
    onLine: (line: string) => void
  ) => Promise<LocalRunResult>
}

const exitIfCancelled = <T>(value: T): Exclude<T, symbol> => {
  if (isCancel(value)) {
    cancel('Submission cancelled.')
    process.exit(0)
  }
  return value as Exclude<T, symbol>
}

const isInteractive = (): boolean =>
  Boolean(process.stdin.isTTY && process.stdout.isTTY)

const dockerRunner = async (
  dataDir: string,
  headful: boolean
): Promise<Runner> => {
  await ensureLocalDockerEndpoint()
  const image = await ensureDockerImage()

  const probe = await probeHostNetworking(image, dataDir)
  if (!probe.succeeded) {
    const details = probe.error
      ? `\n\nDocker host-network probe output:\n${probe.error}`
      : ''
    throw new Error(
      `Docker host networking could not reach 127.0.0.1.${details}\n\nEnable Docker host networking and retry:\nhttps://docs.docker.com/engine/network/drivers/host/\n\nOr relaunch with --local.`
    )
  }
  if (headful) {
    await probeDockerDisplay(image)
  }

  return {
    inspect: source => inspectInDocker(image, source),
    install: inspection => installInDocker(image, inspection),
    run: (request, onLine) => runInDocker(image, request, onLine),
  }
}

// evaluates the config on the host, Docker keeps it isolated
const hostRunner = async (cacheDir: string): Promise<Runner> => {
  const { inspectLocalChallenge, runLocalChallenge } =
    await import('@rctf/admin-bot/src/local-runner')
  return {
    inspect: inspectLocalChallenge,
    install: async () => undefined,
    run: (request, onLine) => runLocalChallenge(request, onLine, cacheDir),
  }
}

const promptLocalTarget = async (
  configPath: string,
  verbose: boolean,
  history: string[]
): Promise<LocalTarget> => {
  const composeErrors: string[] = []
  const discovered = await discoverLocalTargets(configPath, message => {
    composeErrors.push(message)
    if (verbose) {
      log.warn(message)
    }
  })
  if (discovered.length === 1) {
    return discovered[0]!
  }
  if (discovered.length > 1) {
    if (!isInteractive()) {
      throw new Error(
        `Multiple local targets were discovered (${discovered.map(target => target.url).join(', ')}). Pass --target.`
      )
    }
    const index = exitIfCancelled(
      await select({
        message: 'Local target',
        options: discovered.map((target, index) => ({
          value: index,
          label: `${target.service ?? 'service'} - ${target.url}`,
          hint: target.containerPort
            ? `container port ${target.containerPort}`
            : undefined,
        })),
      })
    )
    return discovered[index]!
  }

  const reasons = composeErrors.join('\n\n')
  if (!isInteractive()) {
    throw new Error(
      `No local target was discovered and none was given. Pass --target.${reasons ? `\n\n${reasons}` : ''}`
    )
  }
  if (reasons && !verbose) {
    log.warn(reasons)
  }
  const value = exitIfCancelled(
    await historyText({
      message: 'Local target (failed to find in a Compose file)',
      placeholder: 'http://localhost:...',
      history,
      validate: value => {
        try {
          normalizeLocalTarget(value)
          return undefined
        } catch (err) {
          return errorMessage(err)
        }
      },
    })
  )
  return normalizeLocalTarget(value)
}

const collectInputs = async (
  entries: [string, RegexRule][],
  positional: string[],
  history: InputHistory
): Promise<Record<string, string>> => {
  const inputs = collectPositionalInputs(entries, positional)
  const missing = entries.slice(positional.length)
  if (missing.length > 0 && !isInteractive()) {
    throw new Error(
      `Missing required input arguments: ${missing.map(([name]) => name).join(', ')}. Pass all config inputs as positional arguments when running noninteractively.`
    )
  }

  for (const [name, rule] of missing) {
    inputs[name] = exitIfCancelled(
      await historyText({
        message: name,
        placeholder: rule.pattern,
        validate: value => validateInput(value, rule),
        history: history.inputs[name] ?? [],
      })
    )
  }
  return inputs
}

const saveInputHistory = (
  dataDir: string,
  localTarget: LocalTarget | undefined,
  inputs: Record<string, string>
): Promise<void> =>
  updateCliState(dataDir, ({ inputHistory, ...state }) => ({
    ...state,
    inputHistory: {
      localTarget: localTarget
        ? mergeInputHistory(inputHistory.localTarget, [localTarget.url])
        : inputHistory.localTarget,
      inputs: {
        ...inputHistory.inputs,
        ...Object.fromEntries(
          Object.entries(inputs).map(([name, value]) => [
            name,
            mergeInputHistory(inputHistory.inputs[name] ?? [], [value]),
          ])
        ),
      },
    },
  }))

const submit = async (args: Args): Promise<boolean> => {
  const configPath = resolve(args.config)
  const paths = envPaths('rctf-admin-bot')
  const runner = args.local
    ? await hostRunner(paths.cache)
    : await dockerRunner(paths.data, args.headful)

  intro(pc.bgCyan(pc.black(' rCTF admin bot ')))
  if (args.headful && !args.local) {
    log.warn(
      'Headful runs connect the config to your X server, where it can read and control other windows. Point DISPLAY at a nested server such as Xephyr to isolate it.'
    )
  }

  const timeoutOverride = parseTimeout(args.timeout)
  const source = await readFile(configPath, 'utf8').catch(err => {
    throw new Error(`Could not read ${configPath}: ${errorMessage(err)}`)
  })
  const inspection = await runner.inspect(source)

  const needsInstancerTarget = inspection.requireInstancerInstancesRunning
  const needsRestrictionTarget =
    inspection.hasDomainRestrictions && !args['restrict-domains']
  if (args.target && !needsInstancerTarget && !needsRestrictionTarget) {
    throw new Error(
      '--target requires blocking domain restrictions or requireInstancerInstancesRunning in the config'
    )
  }

  const { inputHistory } = await loadCliState(paths.data)
  let localTarget: LocalTarget | undefined
  if (args.target) {
    localTarget = normalizeLocalTarget(args.target)
  } else if (needsInstancerTarget || needsRestrictionTarget) {
    localTarget = await promptLocalTarget(
      configPath,
      args.verbose,
      inputHistory.localTarget
    )
  }
  if (localTarget) {
    log.info(`Local target: ${localTarget.url}`)
  }

  const bypassDomainRestrictionOrigins =
    needsRestrictionTarget && localTarget
      ? [new URL(localTarget.url).origin]
      : []
  if (bypassDomainRestrictionOrigins.length > 0) {
    log.warn(
      `Domain restrictions are bypassed for the local target ${bypassDomainRestrictionOrigins[0]}. Other destinations remain restricted. Use --restrict-domains to enforce the config unchanged.`
    )
  }

  const normalizeRules = shouldNormalizeInputRules(args)
  const inputs = await collectInputs(
    Object.entries(inspection.inputs).map(([name, rule]) => [
      name,
      normalizeRules ? localizePublicUrlRule(rule) : rule,
    ]),
    args._.slice(1),
    inputHistory
  )
  await saveInputHistory(paths.data, localTarget, inputs).catch(() => undefined)

  const installSpinner = spinner()
  installSpinner.start(`Preparing ${inspection.browser}`)
  let browserBuildId: string | undefined
  try {
    browserBuildId = await runner.install(inspection)
  } catch (err) {
    installSpinner.stop(pc.red(`Could not prepare ${inspection.browser}`))
    throw err
  }
  installSpinner.stop(`Prepared ${inspection.browser}`)

  const flag = process.env.FLAG ?? DEFAULT_FLAG
  const request: LocalRunRequest = {
    action: 'run',
    source,
    inputs,
    browserBuildId,
    job: {
      challengeId: 'local-challenge',
      configRevision: 'local',
      userId: 'local-user',
      submittedAt: new Date().toISOString(),
      flags: [{ provider: 'flags/local', flag }],
      flag,
      instancerInstances:
        needsInstancerTarget && localTarget
          ? [localTargetToInstance(localTarget)]
          : [],
    },
    options: {
      headless: !args.headful,
      showAllHooks: args.show,
      timeoutMilliseconds: timeoutOverride === 0 ? undefined : timeoutOverride,
      disableTimeout: timeoutOverride === 0,
      bypassDomainRestrictionOrigins,
      live: args.live,
    },
  }

  const timeoutDescription =
    timeoutOverride === 0
      ? 'no timeout'
      : `${timeoutOverride ?? inspection.timeoutMilliseconds}ms timeout`
  const runMessage = `Running ${inspection.browser} (${args.headful ? 'headful' : 'headless'}, ${timeoutDescription})`
  const runSpinner = spinner()
  runSpinner.start(runMessage)
  if (args.live) {
    runSpinner.stop(runMessage)
  }

  let result: LocalRunResult
  try {
    result = await runner.run(request, line => {
      const rendered = renderLogs(line, args.verbose)
      if (rendered) {
        process.stdout.write(`${rendered}\n`)
      }
    })
  } catch (err) {
    if (!args.live) {
      runSpinner.stop(pc.red('Job failed'))
    }
    throw err
  }

  const status = result.succeeded
    ? pc.green('Job completed')
    : pc.red('Job failed')
  if (args.live) {
    if (result.succeeded) {
      log.success(status)
    } else {
      log.error(status)
    }
  } else {
    runSpinner.stop(status)
    const logs = renderLogs(result.logs, args.verbose)
    if (logs) {
      process.stdout.write(`\n${logs}\n\n`)
    }
  }
  return result.succeeded
}

const main = defineCommand({
  meta: {
    name: 'rctf-admin-bot',
    description: 'Try an rCTF admin bot submission locally',
  },
  args,
  run: async ({ args }) => {
    let succeeded: boolean
    try {
      succeeded = await submit(args)
    } catch (err) {
      cancel(errorMessage(err))
      process.exit(1)
    }

    if (succeeded) {
      outro(pc.green('The submission completed successfully.'))
    } else {
      outro(pc.red('The submission failed.'))
    }
    // --local runs challenge timers in this process, they can outlive the handler
    process.stdout.write('', () => process.exit(succeeded ? 0 : 1))
  },
})

runMain(main, { rawArgs: normalizeCliAliases(process.argv.slice(2)) })
