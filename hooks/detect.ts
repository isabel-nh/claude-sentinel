import type { Host } from './host.ts'
import { isPruned } from './rules.ts'
import { resolve, type Table } from './types.ts'

export type StatusEntry = { x: string; y: string; path: string }

// `git status --porcelain -z`: "XY path\0", with a rename or copy (X = R/C)
// followed by one extra field holding the source path.
export function parseStatusZ(stdout: string): StatusEntry[] {
  const fields = stdout.split('\u0000')
  const out: StatusEntry[] = []
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!
    if (f.length < 4) continue
    out.push({ x: f[0]!, y: f[1]!, path: f.slice(3) })
    if (f[0] === 'R' || f[0] === 'C') i++
  }
  return out
}

// Content hash of each worktree-dirty typed file, keyed by repo-relative path.
export type Snapshot = ReadonlyMap<string, string>

const MAX_SNAPSHOT = 2000
const CHUNK = 150

async function dirtyEntries(host: Host, root: string, table: Table): Promise<StatusEntry[] | undefined> {
  const r = await host.git(['status', '--porcelain', '-uall', '-z'], root)
  if (r.exitCode !== 0) return undefined
  return parseStatusZ(r.stdout).filter(({ y, path }) => y !== ' ' && resolve(table, path) !== undefined && !isPruned(path))
}

async function dirtyTyped(host: Host, root: string, table: Table): Promise<string[] | undefined> {
  return (await dirtyEntries(host, root, table))?.map(e => e.path)
}

const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
const CONFLICT_MARKER = /^(?:(?:<{7}|>{7}|\|{7})(?: .*)?|={7})$/
const textLines = (text: string) => text.split('\n').map(l => l.replace(/\r$/, ''))

// A conflicted path whose working-tree copy git wrote. A content conflict
// (both sides changed it) still holds its markers, and every other line comes
// from one of the path's index stages. A delete/modify conflict holds one
// stage exactly. A resolution (markers gone) or an added line fails, and the
// file gets its sentinel as any other.
export async function gitConflictCopy(host: Host, root: string, entry: StatusEntry): Promise<boolean> {
  const status = `${entry.x}${entry.y}`
  if (!UNMERGED.has(status)) return false
  const work = await host.bash('cat -- "$1"', [`${root}/${entry.path}`])
  if (work.exitCode !== 0 || work.stdout.includes('\u0000')) return false
  const stages = (await Promise.all([1, 2, 3].map(n => host.git(['cat-file', 'blob', `:${n}:${entry.path}`], root)))).filter(s => s.exitCode === 0)
  const lines = textLines(work.stdout)
  if (status !== 'UU' && status !== 'AA') return stages.some(s => textLines(s.stdout).join('\n') === lines.join('\n'))
  const seen = new Set(stages.flatMap(s => textLines(s.stdout)))
  const marked = lines.some(l => l.startsWith('<'.repeat(7))) && lines.some(l => l.startsWith('>'.repeat(7)))
  return marked && lines.every(l => l === '' || seen.has(l) || CONFLICT_MARKER.test(l))
}

export const LOCK_WAIT_TICKS = 600
const LOCK_WAIT = 'f=$(git -C "$1" rev-parse --path-format=absolute --git-path index.lock) || exit 0; i=0; while [ -e "$f" ]; do [ "$i" -ge "$2" ] && exit 75; sleep 0.1; i=$((i+1)); done'

// Another git process (a merge another agent runs, a checkout in a terminal)
// holds index.lock while it rewrites the working tree. Until its new index
// lands, status reports every file it wrote as changed. false: the lock
// outlasted the wait (60 s by default). A failed check fails open.
export async function indexSettled(host: Host, root: string, ticks = LOCK_WAIT_TICKS): Promise<boolean> {
  return (await host.bash(LOCK_WAIT, [root, String(ticks)])).exitCode !== 75
}

// Raw bytes (--no-filters), one hash per path; undefined unless every path
// hashed. `write` also stores each blob, so its content can be read back later.
export async function hashAll(host: Host, root: string, paths: readonly string[], write = false): Promise<string[] | undefined> {
  const out: string[] = []
  for (let i = 0; i < paths.length; i += CHUNK) {
    const chunk = paths.slice(i, i + CHUNK)
    const r = await host.git(['hash-object', ...(write ? ['-w'] : []), '--no-filters', '--', ...chunk], root)
    const hashes = r.exitCode === 0 ? r.stdout.split(/\r?\n/).filter(h => h !== '') : []
    if (hashes.length !== chunk.length) return undefined
    out.push(...hashes)
  }
  return out
}

// Taken before a command runs. undefined (git failed, or too many dirty files)
// leaves changedSince to compare modification times instead.
export async function snapshot(host: Host, root: string, table: Table): Promise<Snapshot | undefined> {
  const paths = await dirtyTyped(host, root, table)
  if (paths === undefined || paths.length > MAX_SNAPSHOT) return undefined
  const hashes = await hashAll(host, root, paths)
  return hashes === undefined ? undefined : new Map(paths.map((p, i) => [p, hashes[i]!]))
}

// Worktree-dirty typed files the command changed. With a snapshot: files that
// were not dirty before, or whose content differs from it, whatever their
// modification time (a rename keeps it, `touch -d` resets it). Without one:
// files modified after `start`.
export async function changedSince(host: Host, root: string, start: number, table: Table, before?: Snapshot): Promise<string[]> {
  const entries = await dirtyEntries(host, root, table)
  if (entries === undefined) return []
  const conflicts = await Promise.all(entries.map(e => gitConflictCopy(host, root, e)))
  const paths = entries.filter((_, i) => !conflicts[i]).map(e => e.path)
  if (before !== undefined) {
    const known = paths.filter(p => before.has(p))
    const hashes = await hashAll(host, root, known)
    if (hashes !== undefined) {
      const differs = new Set(known.filter((p, i) => hashes[i] !== before.get(p)))
      return paths.filter(p => !before.has(p) || differs.has(p)).map(p => `${root}/${p}`)
    }
  }
  const out: string[] = []
  for (const path of paths) {
    const abs = `${root}/${path}`
    const mtime = await host.mtimeMs(abs)
    if (mtime !== undefined && mtime > start) out.push(abs)
  }
  return out
}
