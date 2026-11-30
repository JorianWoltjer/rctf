import { TextPrompt, updateSettings, type State } from '@clack/core'
import type { Readable, Writable } from 'node:stream'
import pc from 'picocolors'
import { InputHistoryNavigator } from './history'

updateSettings({ aliases: { '\x04': 'cancel' } })

const symbol = (state: State): string => {
  switch (state) {
    case 'cancel':
      return pc.red('■')
    case 'error':
      return pc.yellow('▲')
    case 'submit':
      return pc.green('◇')
    default:
      return pc.cyan('◆')
  }
}

interface HistoryTextOptions {
  message: string
  placeholder?: string
  validate?: (value: string) => string | Error | undefined
  history: string[]
  input?: Readable
  output?: Writable
}

class HistoryTextPrompt extends TextPrompt {
  private readonly history: InputHistoryNavigator

  constructor(options: HistoryTextOptions) {
    super({
      input: options.input,
      output: options.output,
      validate: value => options.validate?.(value ?? ''),
      placeholder: options.placeholder,
      render() {
        const bar = '│'
        const end = '└'
        const title = `${pc.gray(bar)}\n${symbol(this.state)}  ${options.message}\n`
        const placeholder = options.placeholder
          ? pc.inverse(options.placeholder[0]!) +
            pc.dim(options.placeholder.slice(1))
          : pc.inverse(pc.hidden('_'))
        const value = !this.value ? placeholder : this.userInputWithCursor

        if (this.state === 'error') {
          return `${title.trim()}\n${pc.yellow(bar)}  ${value}\n${pc.yellow(end)}  ${pc.yellow(this.error)}\n`
        }
        if (this.state === 'submit') {
          return `${title}${pc.gray(bar)}  ${pc.dim(this.value || options.placeholder)}`
        }
        if (this.state === 'cancel') {
          const cancelled = pc.strikethrough(pc.dim(this.value ?? ''))
          return `${title}${pc.gray(bar)}  ${cancelled}${this.value?.trim() ? `\n${pc.gray(bar)}` : ''}`
        }
        return `${title}${pc.cyan(bar)}  ${value}\n${pc.cyan(end)}\n`
      },
    })

    this.history = new InputHistoryNavigator(options.history)
    this.on('cursor', action => {
      if (action === 'up') {
        this.replaceValue(this.history.previous(this.value ?? ''))
      } else if (action === 'down') {
        this.replaceValue(this.history.next(this.value ?? ''))
      }
    })
  }

  private replaceValue(value: string): void {
    this._clearUserInput()
    this._setUserInput(value, true)
  }
}

export const historyText = async (options: HistoryTextOptions) =>
  (await new HistoryTextPrompt(options).prompt()) ?? ''
