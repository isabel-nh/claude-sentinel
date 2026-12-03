import { expect, test } from 'claude-code/testing'
import { abandoned, onBash, cancelled } from '../hooks/bash.ts'
import type { Ctx } from '../hooks/ctx.ts'
import { hookPaths, type ProcessEnv } from '../hooks/git-hooks.ts'
import { fakeHost } from './fake-host.ts'

type Out = { deny?: string; result?: unknown }

// The routed path: the hooks ride in the process environment, so Bash
// hooks queue one at a time.
function routedCtx(signal?: AbortSignal): Ctx {
  const host = fakeHost({ files: { 'C:/r/.git': 'gitdir: x' } })
  const env = new Map<string, string>()
  const processEnv: ProcessEnv = {
    get: async name => env.get(name),
    set: async (name, value) => (value === undefined ? env.delete(name) : env.set(name, value), true),
  }
  return {
    host: async () => host,
    cwd: async () => 'C:/r',
    notify: async () => {},
    table: new Map(),
    hooksEnv: async () => hookPaths('C:/Users/u'),
    processEnv,
    ...(signal === undefined ? {} : { signal }),
  } as Ctx
}

const pause = () => new Promise(r => setTimeout(r, 10))

test('a queued Bash hook whose call is abandoned returns at once and never runs the command', async () => {
  let release!: () => void
  const hold = new Promise<void>(r => (release = r))
  const ran: string[] = []
  const next = (command: string) => async (e: { command: string }): Promise<Out> => {
    ran.push(e.command)
    if (command === 'sleep 1') await hold
    return { result: 'ok' }
  }
  const first = onBash(routedCtx(), { command: 'sleep 1' }, next('sleep 1'))
  for (let i = 0; i < 300 && ran.length === 0; i++) await pause()

  const stop = new AbortController()
  const second = onBash(routedCtx(stop.signal), { command: 'ls' }, next('ls'))
  await pause()
  stop.abort()
  const r = await Promise.race([second, new Promise<'hung'>(res => setTimeout(() => res('hung'), 1000))])
  expect(r).toEqual({ deny: cancelled('Bash') })

  release()
  await first
  for (let i = 0; i < 20; i++) await pause()
  expect(ran).toEqual(['sleep 1'])
})

test('the queue goes on after an abandoned entry', async () => {
  const stop = new AbortController()
  stop.abort()
  const ran: string[] = []
  const next = async (e: { command: string }): Promise<Out> => (ran.push(e.command), { result: 'ok' })
  expect(await onBash(routedCtx(stop.signal), { command: 'echo a' }, next)).toEqual({ deny: cancelled('Bash') })
  expect(await onBash(routedCtx(), { command: 'echo b' }, next)).toEqual({ result: 'ok' })
  expect(ran).toEqual(['echo b'])
})

test('a call abandoned while its command runs returns at once; the next command still waits for it', async () => {
  let release!: () => void
  const hold = new Promise<void>(r => (release = r))
  const ran: string[] = []
  const next = async (e: { command: string }): Promise<Out> => {
    ran.push(e.command)
    if (e.command === 'sleep 1') await hold
    return { result: 'ok' }
  }
  const stop = new AbortController()
  const first = onBash(routedCtx(stop.signal), { command: 'sleep 1' }, next)
  for (let i = 0; i < 300 && ran.length === 0; i++) await pause()
  const second = onBash(routedCtx(), { command: 'ls' }, next)
  stop.abort()
  expect(await first).toEqual({ deny: abandoned('Bash') })
  for (let i = 0; i < 20; i++) await pause()
  expect(ran).toEqual(['sleep 1'])
  release()
  expect(await second).toEqual({ result: 'ok' })
  expect(ran).toEqual(['sleep 1', 'ls'])
})

test('a call abandoned before the command starts does not run it', async () => {
  const stop = new AbortController()
  stop.abort()
  const ctx = { ...routedCtx(stop.signal), processEnv: undefined }
  const ran: string[] = []
  const r = await onBash(ctx, { command: 'echo a' }, async e => (ran.push(e.command), { result: 'ok' }) as Out)
  expect(r).toEqual({ deny: cancelled('Bash') })
  expect(ran).toEqual([])
})
