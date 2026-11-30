import type { Host } from './host.ts'

// Files git ignores are skipped like the PRUNED directories, but an agent can
// write ignore rules (.git/info/exclude, core.excludesFile, an edited
// .gitignore). A path is skipped only when the rules ignore it now and the
// .gitignore files at `head` ignore it too, and `head` does not hold it. An
// ignore edit can therefore only widen what the mod judges: a removed pattern
// takes effect at once, an added one only after a person commits it.

// `skip_ignored <head> <path>...`, run at the top of the working tree: prints
// the skipped paths, one per line. A failed step prints nothing, so every path
// is judged. Its own subshell keeps the trap, exits and environment local.
// `check-ignore` refuses literal pathspecs, which the pre-commit scan turns on.
export const SKIP_IGNORED_SH = String.raw`skip_ignored() (
  export GIT_LITERAL_PATHSPECS=0
  h=$1; shift
  t=$(mktemp -d 2>/dev/null) || exit 0
  trap 'rm -rf "$t"' EXIT
  for p in "$@"; do printf '%s:%s\n' "$h" "$p"; done | git cat-file --batch-check 2>/dev/null |
    awk -v n=$((${'$'}{#h} + 2)) '/ missing$/ { print substr($0, n, length($0) - n - 7) }' > "$t/absent" || exit 0
  [ -s "$t/absent" ] || exit 0
  tr '\n' '\0' < "$t/absent" | git check-ignore --no-index -z --stdin > "$t/now" 2>/dev/null
  [ $? -le 1 ] && [ -s "$t/now" ] || exit 0
  mkdir "$t/w" && : > "$t/x" || exit 0
  git ls-tree -r -z --name-only "$h" 2>/dev/null | tr '\0' '\n' | grep -E '(^|/)\.gitignore$' > "$t/rules"
  while IFS= read -r g; do
    mkdir -p "$t/w/$(dirname "$g")" && git cat-file blob "$h:$g" > "$t/w/$g" 2>/dev/null || exit 0
  done < "$t/rules"
  out=$( unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE
    cd "$t/w" && git init -q --template= . && git -c core.excludesFile="$t/x" check-ignore --no-index -z --stdin < "$t/now" 2>/dev/null | tr '\0' '\n' )
  printf '%s\n' "$out"
)`

const MAX_PATHS = 500

// The paths of `paths` skipped under every head of `heads`. An unborn head has
// no committed rules, so nothing is skipped.
export async function ignoredSkips(host: Host, repo: string, heads: readonly (string | undefined)[], paths: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(heads)]
  const asked = paths.filter(p => !/[\r\n]/.test(p))
  if (asked.length === 0 || asked.length > MAX_PATHS || unique.length === 0 || unique.includes(undefined)) return new Set()
  let skipped: Set<string> | undefined
  for (const head of unique) {
    const r = await host.bash(`${SKIP_IGNORED_SH}\ncd "$1" && shift && skip_ignored "$@"`, [repo, head!, ...asked])
    const found = new Set(r.exitCode === 0 ? r.stdout.split(/\r?\n/).filter(p => asked.includes(p)) : [])
    skipped = skipped === undefined ? found : new Set([...skipped].filter(p => found.has(p)))
  }
  return skipped ?? new Set()
}
