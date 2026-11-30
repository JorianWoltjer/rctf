const MAX_HISTORY_ENTRIES = 100

export const normalizeInputHistory = (values: string[]): string[] =>
  [...new Set(values.filter(Boolean))].slice(0, MAX_HISTORY_ENTRIES)

export const mergeInputHistory = (
  history: string[],
  inputs: string[]
): string[] => normalizeInputHistory([...inputs.toReversed(), ...history])

export class InputHistoryNavigator {
  private index = -1
  private draft = ''

  constructor(private readonly values: string[]) {}

  previous(current: string): string {
    if (this.values.length === 0) {
      return current
    }
    if (this.index === -1) {
      this.draft = current
    }
    this.index = Math.min(this.index + 1, this.values.length - 1)
    return this.values[this.index]!
  }

  next(current: string): string {
    if (this.index === -1) {
      return current
    }
    this.index--
    return this.index === -1 ? this.draft : this.values[this.index]!
  }
}
