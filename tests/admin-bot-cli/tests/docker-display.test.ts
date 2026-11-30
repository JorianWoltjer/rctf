import { describe, expect, test } from 'bun:test'
import { displayXauthority } from '../../../apps/admin-bot-cli/src/docker-display'

const xauthorityRecord = (number: string, data: Buffer): Buffer => {
  const fields = [
    Buffer.from('host'),
    Buffer.from(number),
    Buffer.from('MIT-MAGIC-COOKIE-1'),
    data,
  ]
  return Buffer.concat([
    Buffer.from([0, 0]),
    ...fields.flatMap(value => {
      const length = Buffer.alloc(2)
      length.writeUInt16BE(value.length)
      return [length, value]
    }),
  ])
}

describe('displayXauthority', () => {
  test('keeps only matching cookies with a wildcard family', () => {
    const matching = xauthorityRecord('10', Buffer.alloc(16, 0xab))
    const unrelated = xauthorityRecord('11', Buffer.alloc(16, 0xcd))
    const expected = Buffer.from(matching)
    expected.writeUInt16BE(0xffff)

    expect(
      displayXauthority(Buffer.concat([unrelated, matching]), '10')
    ).toEqual(expected)
  })

  test('rejects truncated files', () => {
    const record = xauthorityRecord('10', Buffer.alloc(16))
    expect(() =>
      displayXauthority(record.subarray(0, record.length - 1), '10')
    ).toThrow('Invalid Xauthority file')
  })
})
