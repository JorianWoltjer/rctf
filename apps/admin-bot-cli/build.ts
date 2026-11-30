import { buildApp } from '@rctf/build'

await buildApp({
  root: import.meta.dir,
  entrypoints: ['src/cli.ts'],
})
