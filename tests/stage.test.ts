import { expect, test } from 'claude-code/testing'
import { stagingShared } from '../hooks/stage.ts'

test('a staging call on its own, or after a cd, is not shared', () => {
  expect(stagingShared('git add src/a.cs')).toBe(false)
  expect(stagingShared('cd C:/r && git add -A')).toBe(false)
  expect(stagingShared('git -C C:/r add a.cs b.cs; git stage c.cs')).toBe(false)
  expect(stagingShared('(cd "$WT" && git add .)')).toBe(false)
  expect(stagingShared("git add -p db/schema.sql <<< $'y\\nn\\n'")).toBe(false)
  expect(stagingShared('git add a.cs >/dev/null 2>&1')).toBe(false)
  expect(stagingShared('git add a.cs &>/dev/null')).toBe(false)
  expect(stagingShared('ls && git status')).toBe(false)
})

test('a staging call next to a write, a commit or any other command is shared', () => {
  expect(stagingShared("printf 'x' > a.cs && git add a.cs")).toBe(true)
  expect(stagingShared('git add a.cs && git commit -m x')).toBe(true)
  expect(stagingShared('echo x > a.cs\ngit add a.cs')).toBe(true)
  expect(stagingShared('echo x > a.cs & git add a.cs')).toBe(true)
  expect(stagingShared("printf 'y\\n' | git add -p a.cs")).toBe(true)
})

test('staging hidden in a shell, an alias or a substitution is shared', () => {
  expect(stagingShared('sh -c "echo x > a.cs; git add a.cs"')).toBe(true)
  expect(stagingShared('git -c alias.a=add a a.cs')).toBe(true)
  expect(stagingShared('git add $(echo x > a.cs; echo a.cs)')).toBe(true)
  expect(stagingShared('git a\'d\'d a.cs; true')).toBe(true)
})

test('a staging verb in a comment does not count', () => {
  expect(stagingShared('echo x > a.cs # then git add a.cs')).toBe(false)
})
