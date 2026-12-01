import { expect, test } from 'claude-code/testing'
import { reloadNotice, unseenEdits } from '../hooks/reload.ts'
import { MARKER } from '../hooks/rules.ts'
import { BUILTIN_TABLE } from '../hooks/types.ts'
import { fakeEngine } from './fake-engine.ts'
import { fakeHost } from './fake-host.ts'

const STATUS = [' M late.cs', ' M early.cs', '?? new.ts', ' M marked.cs', 'M  staged.cs', ' M notes.md'].join('\u0000') + '\u0000'

test('unseenEdits lists covered dirty files changed after the last hook run that carry no sentinel', async () => {
  const host = fakeHost({
    git: args => ({ exitCode: 0, stdout: args[0] === 'status' ? STATUS : '', stderr: '' }),
    mtimes: { 'C:/r/late.cs': 20, 'C:/r/early.cs': 5, 'C:/r/new.ts': 30, 'C:/r/marked.cs': 20, 'C:/r/staged.cs': 20, 'C:/r/notes.md': 20 },
    files: {
      'C:/r/late.cs': 'class Late {}\n',
      'C:/r/early.cs': 'class Early {}\n',
      'C:/r/new.ts': 'export const n = 1\n',
      'C:/r/marked.cs': `// ${MARKER}\nclass Marked {}\n`,
    },
  })
  expect(await unseenEdits(host, 'C:/r', 10, BUILTIN_TABLE)).toEqual(['C:/r/late.cs', 'C:/r/new.ts'])
})

test('unseenEdits skips a file it cannot read and returns nothing when git fails', async () => {
  const unreadable = fakeHost({ git: () => ({ exitCode: 0, stdout: ' M gone.cs\u0000', stderr: '' }), mtimes: { 'C:/r/gone.cs': 20 } })
  expect(await unseenEdits(unreadable, 'C:/r', 10, BUILTIN_TABLE)).toEqual([])
  const broken = fakeHost({ git: () => ({ exitCode: 128, stdout: '', stderr: 'not a repo' }) })
  expect(await unseenEdits(broken, 'C:/r', 10, BUILTIN_TABLE)).toEqual([])
})

test('a session.start after an earlier copy ran reports files edited since its last hook run', async ($, on) => {
  let clock = 100
  const engine = fakeEngine(on, {
    now: () => clock,
    cwd: 'C:/r',
    files: { 'C:/r/.git': '', 'C:/r/a.cs': 'class A {}\n' },
    mtimes: { 'C:/r/a.cs': 50 },
    git: args => ({ exitCode: 0, stdout: args[0] === 'status' ? ' M a.cs\u0000' : '', stderr: '' }),
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: 'C:/r', surface: 'desktop', isInteractive: true })
  expect(engine.toasts).toEqual([])
  clock = 200
  engine.put('C:/r/a.cs', 'class A { int x; }\n')
  clock = 300
  await $.session.start({ cwd: 'C:/r', surface: 'desktop', isInteractive: true })
  expect(engine.toasts).toEqual([reloadNotice(['C:/r/a.cs'])])
  clock = 400
  await $.session.start({ cwd: 'C:/r', surface: 'desktop', isInteractive: true })
  expect(engine.toasts.length).toBe(1)
})

test('reloadNotice names each file, and caps a long list', () => {
  expect(reloadNotice(['C:/r/a.cs'])).toBe(
    'sentinel: the mod was reloaded. Edits made while it was not loaded got no sentinel line. These covered files changed since its last check and carry none:\n  C:/r/a.cs\nReview them, or edit each one again so the mod marks it.',
  )
  const many = Array.from({ length: 25 }, (_, i) => `C:/r/f${i}.cs`)
  const text = reloadNotice(many)
  expect(text).toContain('  C:/r/f19.cs\n')
  expect(text).not.toContain('f20.cs')
  expect(text).toContain('and 5 more')
})
