import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  InputHistoryNavigator,
  mergeInputHistory,
} from '../../../apps/admin-bot-cli/src/history'
import {
  loadCliState,
  updateCliState,
} from '../../../apps/admin-bot-cli/src/state'

describe('InputHistoryNavigator', () => {
  test('moves backward and forward while preserving the draft', () => {
    const history = new InputHistoryNavigator(['second', 'first'])

    expect(history.previous('draft')).toBe('second')
    expect(history.previous('second')).toBe('first')
    expect(history.previous('first')).toBe('first')
    expect(history.next('first')).toBe('second')
    expect(history.next('second')).toBe('draft')
    expect(history.next('draft')).toBe('draft')
  })
})

describe('input history persistence', () => {
  test('stores deduplicated histories separately by field', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rctf-history-'))
    const inputHistory = {
      localTarget: ['http://localhost:8080'],
      inputs: {
        url: mergeInputHistory(['older-url', 'reused'], ['new-url', 'reused']),
        note: ['hello'],
      },
    }

    expect(inputHistory.inputs.url).toEqual(['reused', 'new-url', 'older-url'])
    await updateCliState(directory, state => ({ ...state, inputHistory }))
    expect((await loadCliState(directory)).inputHistory).toEqual(inputHistory)

    const path = join(directory, 'state.json')
    expect(JSON.parse(await readFile(path, 'utf8')).inputHistory).toEqual(
      inputHistory
    )
    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600)
    }
  })

  test('ignores missing or invalid state files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rctf-history-'))
    const empty = { localTarget: [], inputs: {} }
    expect((await loadCliState(directory)).inputHistory).toEqual(empty)

    await writeFile(join(directory, 'state.json'), 'invalid')
    expect((await loadCliState(directory)).inputHistory).toEqual(empty)
  })

  test('keeps valid fields when others are malformed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rctf-history-'))
    await writeFile(
      join(directory, 'state.json'),
      JSON.stringify({
        inputHistory: { localTarget: 'nope', inputs: { url: ['a', '', 'a'] } },
        hostNetworkSuccessAt: 'nope',
      })
    )

    expect(await loadCliState(directory)).toEqual({
      inputHistory: { localTarget: [], inputs: { url: ['a'] } },
    })
  })
})
