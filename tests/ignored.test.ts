import { expect, test } from 'claude-code/testing'
import { ignoredSkips } from '../hooks/ignored.ts'
import { fakeHost } from './fake-host.ts'

const H1 = '1'.repeat(40)
const H2 = '2'.repeat(40)

const answering = (byHead: Record<string, string>) => {
  const calls: (readonly string[])[] = []
  const host = fakeHost({
    bash: (_, args) => {
      calls.push(args)
      return { exitCode: 0, stdout: byHead[args[1]!] ?? '', stderr: '' }
    },
  })
  return { host, calls }
}

test('ignoredSkips runs the check in the repository with the head and the paths', async () => {
  const { host, calls } = answering({ [H1]: 'gen/a.cs\r\n' })
  expect([...(await ignoredSkips(host, 'C:/r', [H1], ['gen/a.cs', 'src/b.cs']))]).toEqual(['gen/a.cs'])
  expect(calls).toEqual([['C:/r', H1, 'gen/a.cs', 'src/b.cs']])
})

test('ignoredSkips keeps only paths skipped under every head', async () => {
  const { host } = answering({ [H1]: 'gen/a.cs\ngen/b.cs\n', [H2]: 'gen/b.cs\n' })
  expect([...(await ignoredSkips(host, 'C:/r', [H1, H2, H1], ['gen/a.cs', 'gen/b.cs']))]).toEqual(['gen/b.cs'])
})

test('ignoredSkips skips nothing for an unborn head, no paths, or a failed check', async () => {
  const { host, calls } = answering({ [H1]: 'gen/a.cs\n' })
  expect((await ignoredSkips(host, 'C:/r', [undefined], ['gen/a.cs'])).size).toBe(0)
  expect((await ignoredSkips(host, 'C:/r', [H1], [])).size).toBe(0)
  expect(calls).toEqual([])
  const failed = fakeHost({ bash: () => ({ exitCode: 1, stdout: 'gen/a.cs\n', stderr: '' }) })
  expect((await ignoredSkips(failed, 'C:/r', [H1], ['gen/a.cs'])).size).toBe(0)
})

test('ignoredSkips never reports a path it was not asked about, nor one with a line break', async () => {
  const { host, calls } = answering({ [H1]: 'gen/a.cs\nother.cs\n' })
  expect([...(await ignoredSkips(host, 'C:/r', [H1], ['gen/a.cs', 'gen/x\ny.cs']))]).toEqual(['gen/a.cs'])
  expect(calls).toEqual([['C:/r', H1, 'gen/a.cs']])
})
