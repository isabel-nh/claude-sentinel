import { changedSince } from './detect.ts'
import type { Host } from './host.ts'
import { carriesSentinel } from './scan.ts'
import type { Table } from './types.ts'

const LISTED = 20

// While the mod is not loaded (between an unload at `/reload-plugins` or an
// update and the next load), no hook sees an Edit, a Write or a Bash command.
// At the next load: covered files that changed since the old copy's last
// hook run, are dirty, and carry no sentinel. A person's edits look the same.
export async function unseenEdits(host: Host, root: string, since: number, table: Table): Promise<string[]> {
  const out: string[] = []
  for (const path of await changedSince(host, root, since, table)) {
    const read = await host.readFile(path)
    if ('bytes' in read && !carriesSentinel(read.bytes, true)) out.push(path)
  }
  return out
}

export function reloadNotice(paths: readonly string[]): string {
  const shown = paths.slice(0, LISTED).map(p => `  ${p}\n`).join('')
  const rest = paths.length > LISTED ? `  and ${paths.length - LISTED} more\n` : ''
  return `sentinel: the mod was reloaded. Edits made while it was not loaded got no sentinel line. These covered files changed since its last check and carry none:\n${shown}${rest}Review them, or edit each one again so the mod marks it.`
}
