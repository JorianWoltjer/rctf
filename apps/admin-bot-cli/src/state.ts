import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod/mini'
import { normalizeInputHistory } from './history'

const STATE_FILE = 'state.json'

const historySchema = z.catch(
  z.pipe(z.array(z.string()), z.transform(normalizeInputHistory)),
  []
)

const stateSchema = z.object({
  inputHistory: z.catch(
    z.object({
      localTarget: historySchema,
      inputs: z.catch(z.record(z.string(), historySchema), {}),
    }),
    { localTarget: [], inputs: {} }
  ),
  hostNetworkProbe: z.catch(
    z.optional(z.object({ endpoint: z.string(), succeededAt: z.number() })),
    undefined
  ),
})

export type CliState = z.output<typeof stateSchema>
export type InputHistory = CliState['inputHistory']

export const loadCliState = async (dataDir: string): Promise<CliState> => {
  try {
    const contents = await readFile(join(dataDir, STATE_FILE), 'utf8')
    return stateSchema.parse(JSON.parse(contents))
  } catch {
    return stateSchema.parse({})
  }
}

export const updateCliState = async (
  dataDir: string,
  update: (state: CliState) => CliState
): Promise<void> => {
  const state = update(await loadCliState(dataDir))
  const path = join(dataDir, STATE_FILE)
  const tmpPath = `${path}.${process.pid}.tmp`

  await mkdir(dataDir, { recursive: true })
  await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o600,
  })
  await rename(tmpPath, path)
}
