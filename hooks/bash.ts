import { bypassDenied, classify, findRoots, hookBypass, normalizeDrive, plumbingCall, plumbingDenied } from './command.ts'
import { applyAndReport, type Ctx } from './ctx.ts'
import { changedSince, indexSettled } from './detect.ts'
import { unstageSentinels } from './gate-tool.ts'
import { baselinePath, routeProcessHooks, splitPrologue, withHooks, type ProcessEnv } from './git-hooks.ts'
import type { Host } from './host.ts'
import { baselineFile, captureBaseline, indexEntries, indexPath, notStagedByCommand, parseMoves, parseRewrites, rollBackUnreviewed, rolledBack, stagedUnreviewed, unchangedStaged, type Baseline } from './origin.ts'
import { mapLimit, scanStagedOrFail } from './scan.ts'
import { stageCalls, stagingDenied, stagingSentinels, stagingShared, stagingSharedDenied } from './stage.ts'

type Result = { deny?: string; context?: readonly string[] }
type Next<E, R> = (e: E) => Promise<R>

const CONCURRENCY = 4

export function commitBlocked(paths: readonly string[]): string {
  return `Commit blocked: sentinel review lines still present in staged files:\n${paths.map(p => `  ${p}\n`).join('')}Remove the sentinel lines after reviewing, then retry.`
}

export function originCommitBlocked(paths: readonly string[]): string {
  return `Commit blocked: staged content adds lines that no reviewed working-tree copy holds:\n${paths.map(p => `  ${p}\n`).join('')}Write the change into the working tree, where it gets a sentinel for review, and stage it after review.`
}

const sameRepo = (baselines: readonly Baseline[], root: string) => {
  const own = baselines.find(b => b.root === root)
  return own === undefined ? [] : baselines.filter(b => b.common === own.common)
}

// The hook environment is injected as a bash prologue, so git cannot be run
// from the PowerShell tool with the pre-commit hook in place.
const POWERSHELL_GIT = /(?:^|[^\w.-])git(?:\.exe)?(?![\w.-])/i

export function powershellGitDenied(): string {
  return 'sentinel: denied: git from the PowerShell tool runs without the sentinel pre-commit hook. Run git commands through the Bash tool.'
}

export async function onPowerShell<E extends { command: string }, R extends Result>(ctx: Ctx, e: E, next: Next<E, R>): Promise<R> {
  return onBash(ctx, e, next, 'PowerShell')
}

export function cancelled(tool: 'Bash' | 'PowerShell'): string {
  return `sentinel (${tool}): the call was abandoned before the command ran; the command did not run.`
}

// With the hooks in the process environment, SENTINEL_BASELINE is one value
// for every child: Bash commands run one at a time, so each sees its own.
// An abandoned call leaves the queue at once: the engine counts a hook that
// runs on past its aborted signal as a runaway, and then fails every hook in
// the worker. Its entry skips its turn; one already running finishes in the
// queue, so the next command still waits for it.
export function abandoned(tool: 'Bash' | 'PowerShell'): string {
  return `sentinel (${tool}): the call was abandoned while the command ran; its checks go on without the call.`
}

let queue: Promise<unknown> = Promise.resolve()
function serial<T>(f: () => Promise<T>, signal: AbortSignal | undefined, skip: (started: boolean) => T): Promise<T> {
  let started = false
  const turn = () => (signal?.aborted ? skip(false) : ((started = true), f()))
  const run = queue.then(turn, turn)
  queue = run.catch(() => undefined)
  if (signal === undefined) return run
  return new Promise<T>((resolve, reject) => {
    const abort = () => resolve(skip(started))
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    run.then(
      v => (signal.removeEventListener('abort', abort), resolve(v)),
      err => (signal.removeEventListener('abort', abort), reject(err)),
    )
  })
}

export async function onBash<E extends { command: string }, R extends Result>(ctx: Ctx, e: E, next: Next<E, R>, tool: 'Bash' | 'PowerShell' = 'Bash'): Promise<R> {
  const ps = tool === 'PowerShell'
  if (ps && POWERSHELL_GIT.test(e.command)) return { deny: powershellGitDenied() } as R
  // With the shims installed, git runs the pre-commit scan itself against the
  // index it commits, whatever staged it and wherever the command runs.
  const paths = ps ? undefined : await ctx.hooksEnv?.()
  // Routed: the hooks ride in the process environment and the command runs as
  // written. Otherwise a prologue in front of the command carries them.
  const routed = paths !== undefined && ctx.processEnv !== undefined && (await routeProcessHooks(ctx.processEnv, paths.dir))
  const skip = (started: boolean) => ({ deny: started ? abandoned(tool) : cancelled(tool) }) as R
  return routed ? serial(() => checked(ctx, e, next, tool, paths.env, ctx.processEnv), ctx.signal, skip) : checked(ctx, e, next, tool, paths?.env, undefined)
}

async function checked<E extends { command: string }, R extends Result>(ctx: Ctx, e: E, next: Next<E, R>, tool: 'Bash' | 'PowerShell', env: string | undefined, processEnv: ProcessEnv | undefined): Promise<R> {
  const host = await ctx.host()
  const cwd = normalizeDrive(await ctx.cwd())
  const ps = tool === 'PowerShell'
  if (ctx.wrapper?.error !== undefined) await ctx.notify('config:commitWrapper', ctx.wrapper.error)
  // The mod's own prologue, sent back as auto mode asks, is not the agent's:
  // every check reads the command behind it.
  const pre = env === undefined || host.home === undefined ? undefined : splitPrologue(e.command, env, host.home)
  const body = pre?.body ?? e.command
  // The rewritten command; unchanged when it already is what the mod would send.
  const wrap = (command: string): E => (command === e.command ? e : ({ ...e, command } as E))

  const c = classify(body, cwd, host.home, ctx.wrapper?.pattern)
  const bypass = hookBypass(body)
  if (bypass !== undefined && (ps || env !== undefined)) return { deny: bypassDenied(bypass) } as R

  const plumbing = plumbingCall(body)
  if (plumbing !== undefined) return { deny: plumbingDenied(plumbing) } as R

  if (!ps && stagingShared(body)) return { deny: stagingSharedDenied() } as R
  for (const call of ps ? [] : stageCalls(body, cwd, host.home)) {
    const hits = await stagingSentinels(host, call, ctx.table)
    if (hits !== undefined && hits.length > 0) return { deny: stagingDenied(hits) } as R
  }

  if (c.kind === 'vcs') return next(env === undefined || processEnv !== undefined ? e : wrap(withHooks(body, env)))

  // A shell expansion ("$WT", `pwd`) cannot be resolved here: scan cwd, and say so.
  const given = c.kind === 'other' ? undefined : c.repo
  const unresolved = given !== undefined && /[$`]/.test(given)
  const repo = given === undefined ? undefined : unresolved ? cwd : normalizeDrive(given)
  if (unresolved) await ctx.notify(`unresolved:${given}`, `sentinel (${tool}): commit repository ${given} is a shell expansion; scanned ${cwd} instead.`)

  const before = c.kind === 'other' ? await findRoots(host, c.anchor, c.paths, cwd) : await findRoots(host, repo!, [], cwd)
  const baselines = (await mapLimit(before, CONCURRENCY, root => captureBaseline(host, root, ctx.table))).filter((b): b is Baseline => b !== undefined)

  if (repo !== undefined) {
    const violations = await scanStagedOrFail(host, repo, ctx.table)
    if (violations === undefined) await ctx.notify(`scan:${repo}`, `sentinel (${tool}): staged-file scan failed in ${repo}; ${env === undefined ? 'the commit was not gated' : 'only the pre-commit hook gates the commit'}.`)
    else if (violations.length > 0) return { deny: commitBlocked(violations) } as R
    // Without a baseline there is no reviewed copy to judge against: the
    // sentinel scan above and the pre-commit hook gate the commit alone.
    const group = before[0] === undefined ? [] : sameRepo(baselines, before[0])
    if (violations !== undefined && before[0] !== undefined && group.length === 0) await ctx.notify(`baseline:${repo}`, `sentinel (${tool}): no review baseline for ${repo}; staged content was not checked against reviewed copies.`)
    const unreviewed = group.length === 0 ? undefined : await stagedUnreviewed(host, repo, group, ctx.table)
    if (unreviewed !== undefined && unreviewed.length > 0) return { deny: originCommitBlocked(unreviewed) } as R
  }

  // The baseline file lives only while the command runs.
  // A replayed prologue keeps its id, so the command runs as it was reviewed;
  // the file behind it is written fresh either way.
  const id = pre?.baselineId ?? `${await host.now()}-${Math.random().toString(36).slice(2, 10)}`
  const file = host.home === undefined ? undefined : baselinePath(host.home, id)
  const dir = file !== undefined && (await host.bash('mkdir -p "${1%/*}"', [file])).exitCode === 0
  const written = dir && env !== undefined && (await host.writeText(file!, baselineFile(baselines)))
  // The shims append the command's ref updates here; a file that is gone after the command means every moved ref is judged.
  const recording = written && (await host.writeText(`${file}.moves`, ''))
  const run = env === undefined || processEnv !== undefined ? e : wrap(withHooks(body, env, written ? file : undefined))
  const exported = processEnv !== undefined && written && (await processEnv.set('SENTINEL_BASELINE', file))

  try {
    const stamps = new Map(await Promise.all(before.map(async root => [root, await indexStamp(host, root)] as const)))
    const start = await host.now()
    if (ctx.signal?.aborted) return { deny: cancelled(tool) } as R
    const result = await next(run)
    // Refused below (auto mode, a permission rule): nothing ran, so nothing is checked.
    if (result.deny !== undefined) return result
    const context: string[] = []

    // Bash calls of concurrent agents are not serialized: let another
    // process's git write finish before judging refs, index and files.
    const unsettled = (await mapLimit(before, CONCURRENCY, async root => ((await indexSettled(host, root)) ? [] : [root]))).flat()
    for (const root of unsettled) await ctx.notify(`lock:${root}`, `sentinel (${tool}): another git process held the index lock in ${root} for over a minute; files it writes may get a sentinel.`)

    // Branches the command moved onto unreviewed commits go back first, so
    // the content they carried shows up below as working-tree changes.
    const recorded = recording ? await host.bash('cat "$1"', [`${file}.moves`]) : undefined
    const moves = recorded?.exitCode === 0 ? parseMoves(recorded.stdout) : undefined
    const rewrites = recorded?.exitCode === 0 ? parseRewrites(recorded.stdout) : undefined
    const rollbacks = await rollBackUnreviewed(host, baselines, ctx.table, dir ? `${file}.revs` : undefined, moves, rewrites)
    if (rollbacks === undefined && baselines.length > 0) await ctx.notify('audit', 'sentinel (Bash): new commits could not be checked for unreviewed content.')
    for (const r of rollbacks ?? []) context.push(rolledBack(r))

    const roots = c.kind === 'other' ? await findRoots(host, c.anchor, c.paths, cwd) : before
    const moved = (
      await mapLimit(roots, CONCURRENCY, async root => {
        const stamp = await indexStamp(host, root)
        return stamp !== undefined && stamp !== stamps.get(root) ? [root] : []
      })
    ).flat()

    // Staged entries the command did not stage keep their sentinel too: a
    // person staged them while the command ran. With no record, or a recorded
    // write to an index the command does not own (one built to be copied over
    // the real index), only entries staged before the command are kept.
    const indexes = new Map(await Promise.all(moved.map(async root => [root, await indexPath(host, root)] as const)))
    const owned = new Set(await Promise.all(roots.map(root => indexes.get(root) ?? indexPath(host, root))))
    const trusted = moves !== undefined && moves.every(m => m.ref !== 'index' || owned.has(m.top.toLowerCase()))
    const exempt = new Map(
      await Promise.all(
        moved.map(async root => {
          const group = sameRepo(baselines, root)
          const path = indexes.get(root)
          if (!trusted || path === undefined) return [root, await unchangedStaged(host, root, group)] as const
          const snap = await host.bash('f="$1.idx.$(printf \'%s\' "$2" | cksum | cut -d" " -f1)"; [ -f "$f" ] || exit 3; cat "$f"', [`${file}.moves`, path])
          if (snap.exitCode !== 0 && snap.exitCode !== 3) return [root, await unchangedStaged(host, root, group)] as const
          return [root, await notStagedByCommand(host, root, group, snap.exitCode === 0 ? indexEntries(snap.stdout) : undefined)] as const
        }),
      ),
    )

    const files = new Map(baselines.map(b => [b.root, b.files] as const))
    const changed = (await Promise.all(roots.map(root => changedSince(host, root, start, ctx.table, files.get(root))))).flat()
    await mapLimit(changed, CONCURRENCY, path => applyAndReport(ctx, host, path, tool))

    // An index the command changed (or created) is checked for staged sentinels.
    const blocked: string[] = []
    await mapLimit(moved, CONCURRENCY, async root => {
      const outcome = await unstageSentinels(host, root, ctx.table, exempt.get(root) ?? (await unchangedStaged(host, root, sameRepo(baselines, root))))
      if ('unstaged' in outcome) blocked.push(...outcome.unstaged.map(p => `${root.replace(/\/$/, '')}/${p}`))
      else await ctx.notify(`staging:${root}`, `sentinel (${tool}): staged-file ${outcome.failed} failed in ${root}; staging was not checked.`)
    })
    if (blocked.length > 0) context.push(stagingBlocked(blocked))
    return context.length === 0 ? result : { ...result, context: [...(result.context ?? []), ...context] }
  } finally {
    if (exported) await processEnv!.set('SENTINEL_BASELINE', undefined)
    if (dir) await host.bash('rm -f "$1" "$1.revs" "$1.moves" "$1".revs.* "$1".moves.idx.*', [file!])
  }
}

export function stagingBlocked(paths: readonly string[]): string {
  return `staging blocked due to presence of sentinels in files: ${paths.join(', ')}`
}

async function indexStamp(host: Host, root: string): Promise<number | undefined> {
  const r = await host.git(['rev-parse', '--git-path', 'index'], root)
  const rel = r.exitCode === 0 ? r.stdout.trim() : ''
  if (rel === '') return undefined
  return host.mtimeMs(/^([A-Za-z]:)?\//.test(rel) ? rel : `${root.replace(/\/$/, '')}/${rel}`)
}
