// AFD-247: a remote Linux host over SSH as the Ansible environment (ADR-0005 amendment). The host
// shares no disk with this machine, so the repository and the probe are copied to a folder there,
// and what a run needs or leaves (its inputs, its events, catalog dumps) travels over the same
// connection. Pure: this module only writes the `ssh` command lines and the scripts they carry;
// `node/ssh` runs them.
//
// Every word that reaches the host is quoted here. The connection is the user's own OpenSSH setup
// (the host is an alias or a name from their config, with their keys or agent): BatchMode keeps it
// from ever asking for a password, and host keys are checked as their config says.
import { fnv1a } from '../flow/semantic';

/** Shell-quotes one word for `sh -c`. */
export function shQuote(word: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`;
}

/** The home folder of the account on the host, written into paths and expanded there. */
export const REMOTE_HOME = '$HOME';

/**
 * Quotes a word for the host's shell, letting `$HOME` in it expand there: the folder on the host
 * is under the account's home unless the user gave an absolute path, and only the host knows
 * where that is.
 */
export function rq(word: string): string {
  if (!word.includes(REMOTE_HOME)) return shQuote(word);
  return word
    .split(REMOTE_HOME)
    .map((part) => (part === '' ? '' : shQuote(part)))
    .join('"$HOME"');
}

export interface SshTarget {
  /** A Host alias of the user's OpenSSH config, or `user@host`. */
  host: string;
  /** The folder on the host this workspace uses: absolute, or starting with `$HOME/`. */
  dir: string;
  /** AFD-564: who copies there: the person and the machine, `dana@laptop`. Only its hash is sent. */
  who?: string;
  /** AFD-564: a run's own copy, beside the folder's (`run1`); none: the copy the probe reads. */
  copy?: string;
  /** With an image there: what runs it. */
  container?: { engine: string };
}

/** A host name ssh takes as a destination, never as an option. */
export function sshHostProblem(host: string): string | undefined {
  if (!host) return 'Set afd.environment.sshHost to the host, as in your SSH config (or user@host)';
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/.test(host))
    return `"${host}" is not a host ssh can connect to: use a Host alias of your SSH config, or user@host`;
  return undefined;
}

/**
 * The folder on the host: the setting as given when absolute, under the home folder otherwise
 * (`~/x` and `x` both mean `$HOME/x`); empty is `.afd/<workspace>`.
 */
export function remoteDir(setting: string, workspace: string): string | { error: string } {
  const given = setting.trim().replace(/\/+$/, '');
  const name =
    workspace.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[-.]+|-+$/g, '') || 'workspace';
  const dir = given || `.afd/${name}`;
  if (/[\0\n\r]/.test(dir) || dir.split('/').includes('..'))
    return { error: 'afd.environment.sshDir must be a plain folder path, without ".."' };
  if (dir.startsWith('/')) return dir;
  return `${REMOTE_HOME}/${dir.replace(/^~\//, '')}`;
}

/**
 * The name of a folder's copy on the host. The folder there can be shared (two checkouts with one
 * name, two people on one account, one `sshDir` for several projects), so each folder of each
 * person and machine has a copy of its own: no run finds the files of another one, also while
 * both run.
 */
function copyName(kind: string, from: string, { who = '', copy }: SshTarget): string {
  // VS Code writes a drive letter small, a shell mostly not: the same folder.
  const path = from
    .replaceAll('\\', '/')
    .replace(/\/+$/, '')
    .replace(/^[A-Z]:/, (d) => d.toLowerCase());
  const id = `${who}\n${path}`;
  return `${kind}-${fnv1a(id)}${fnv1a(`2 ${id}`)}${copy ? `-${copy}` : ''}`;
}

/** Where things are on the host, under the workspace's folder there. `from`: the folders here. */
export function remotePaths(
  target: SshTarget,
  runDir?: string,
  from?: { root: string; probe: string },
) {
  const run = runDir?.replaceAll('\\', '/').replace(/\/+$/, '').split('/').pop();
  return {
    root: `${target.dir}/${from ? copyName('repo', from.root, target) : 'repo'}`,
    probe: `${target.dir}/${from ? copyName('probe', from.probe, target) : 'probe'}`,
    cache: `${target.dir}/cache`,
    /** Files the user copied there by hand (a vault password file). */
    files: `${target.dir}/files`,
    run: run ? `${target.dir}/runs/${run}` : undefined,
  };
}

/**
 * What the probe said of the repository's config, for a run in its own copy: the paths in the
 * folder's copy are the same ones in the run's.
 */
export function inCopy<T>(said: T, from: string, to: string): T {
  // The names are letters, digits and dashes: nothing to escape in JSON or in a pattern.
  const name = (p: string) => p.slice(p.lastIndexOf('/') + 1);
  const there = new RegExp(`/${name(from)}(?![\\w-])`, 'g');
  return JSON.parse(JSON.stringify(said).replace(there, () => `/${name(to)}`)) as T;
}

/** `ssh` up to the command the host runs. No terminal, no questions, a connection that gives up. */
export function sshArgs(host: string): string[] {
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=15',
    '-o',
    'ServerAliveInterval=30',
    host,
  ];
}

/**
 * The command for the host: a script for `sh`, whatever the account's login shell is. One
 * argument, since ssh joins its arguments with spaces and the host's shell parses them again.
 */
export function onHost(host: string, script: string): { command: string; args: string[] } {
  return { command: 'ssh', args: [...sshArgs(host), `sh -c ${shQuote(script)}`] };
}

/**
 * AFD-575: a login shell may print something of its own before the command it is given (a greeting
 * in `.bashrc`, with or without a line break). So what a command here says begins after this line,
 * and who reads it drops what is before (`saidBy`, `ownOutput` in node/ssh/exec).
 */
export const SAYS = 'afd-says';

/** What the command itself printed; undefined when it never got to that. */
export function saidBy(text: string): string | undefined {
  const at = text.indexOf(`${SAYS}\n`);
  return at < 0 ? undefined : text.slice(at + SAYS.length + 1);
}

/** What `ProcessSpec.look` says of a run, whatever is printed around it. */
export const lookedAt = (text: string) => text.match(/afd-run (?:exit \d+|going|gone)\b/g)?.at(-1);

/**
 * The login PATH (pipx puts ansible in ~/.local/bin) without a login shell's output, which would
 * garble the probe's protocol on stdout.
 */
export const LOGIN_PROFILE =
  'for f in /etc/profile "$HOME/.profile"; do [ -r "$f" ] && . "$f"; done >/dev/null 2>&1';

/**
 * Reads values this machine sends on the connection's input, one base64 line each, into exported
 * variables (a vault password, secret inputs): they are never arguments, here or on the host.
 */
export function readFromInput(names: readonly string[]): string {
  return names
    .map((n) => `IFS= read -r afd_in && ${n}=$(printf %s "$afd_in" | base64 -d) && export ${n}`)
    .concat(names.length ? ['unset afd_in'] : [])
    .join(' && ');
}

/** A pattern (ERE) for ansible-playbook of the run in this folder, by its inputs' file. */
export const ofRun = (runDir: string) =>
  `[/]${runDir.replace(/^.*[\\/]/, '').replace(/[^\w-]/g, '.')}/vars\\.json`;

export interface SyncRequest {
  /** The copy (`remotePaths`): the folder under the workspace's folder on the host. */
  into: string;
  /** Another copy beside it that it can start from (a copy on the host, not over the connection). */
  seed?: string;
  /** Change nothing, and exit with COPY_USED, when a run on the host still uses the folder. */
  unlessUsed?: boolean;
}

/** The exit code of a sync that found the folder in use. */
export const COPY_USED = 75;
/** The one of a sync that found an earlier one, whose connection was cut, still waiting there. */
export const COPY_BUSY = 76;

/**
 * Whether an ansible-playbook of the account works in the folder, or a container has it mounted: a
 * run that nobody here follows any more. Only those: the connections Ansible keeps open
 * for a minute after a run stay in the folder too. A program is known by a whole argument of its
 * own: this script, left waiting there by a connection that was cut, has the name in its text. The
 * folder's name is taken apart, and no program is given it as an argument, so that this script never
 * finds itself: a `grep` for it did, and each run then made a copy more.
 */
const usedCheck = (dir: string, into: string, engine?: string) =>
  [
    `afd_n=${shQuote(into)}`,
    `for p in $(ls -l /proc/[0-9]*/cwd 2>/dev/null | sed -n "s#.* /proc/\\([0-9]*\\)/cwd -> .*/$afd_n\\(/.*\\)\\{0,1\\}\\$#\\1#p")`,
    `do if grep -qzxE '(.*/)?ansible-playbook|afd-run-[^ ]*' "/proc/$p/cmdline" 2>/dev/null; then exit ${COPY_USED}; fi`,
    `if grep -qa afd_b= "/proc/$p/cmdline" 2>/dev/null; then afd_b=1; fi; done`,
    `case "$(cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n')" in *"/$afd_n:/work"*) exit ${COPY_USED};; esac`,
    // Its client went with the connection, the container did not.
    ...(engine
      ? [
          `if [ "$(${engine} ps -q --filter "volume=$(cd ${rq(dir)} 2>/dev/null && pwd)/$afd_n" 2>/dev/null)" ]; then exit ${COPY_USED}; fi`,
        ]
      : []),
    `[ -z "$afd_b" ] || exit ${COPY_BUSY}`,
  ].join('; ');

/** The stamp of a whole copy: the digest of what it holds, and of the names of its files there. */
const STAMP = '.afd-stamp';

/**
 * `afd_s` sets `d` to the digest of the current folder's copy, `-` when it is no whole copy or one
 * of its files was changed, moved or deleted since. Python's bytecode, and files a run added, do not
 * count: `afd_c` takes the names of the files with no change since the stamp. Their names and not
 * only their number, since a folder that is moved changes no file in it (AFD-576), and their inode
 * numbers, since two folders with the same names in them can change places (AFD-585); the folder's
 * own time tells nothing, as a run that adds a file there changes it too. (`-0`, no files: a `find`
 * that cannot tell. A stamp of before has another sum, and its copy is made new once.)
 */
const STAMP_OF = [
  `afd_c() { find . -name __pycache__ -prune -o ! -type d ! -name ${STAMP} "$@" -printf '%i %P\\0' | LC_ALL=C sort -z | cksum | tr ' ' -; }`,
  `afd_s() { d=-; if [ -f ${STAMP} ]; then read -r d c < ${STAMP}; [ "\${c##*-}" != 0 ] && [ "$c" = "$(afd_c ! -cnewer ${STAMP})" ] || d=-; fi; }`,
].join('; ');

/**
 * Brings a copy on the host up to date, in one connection. The host first says what it has
 * (`afd-copy <digest> <the seed's> <new, when there was no such folder>`); its input then says
 * what to do (`same`: nothing, `own`: change this copy, `seed`: start from the other one, `full`:
 * all of it anew) and how long the list of paths to delete is, then come that list (NUL-separated)
 * and a tar archive. The workspace's folder is the account's alone.
 */
export function syncCommand(target: SshTarget, r: SyncRequest) {
  const steps = [
    // Before this script is in the folder itself.
    ...(r.unlessUsed
      ? [
          usedCheck(target.dir, r.into, target.container?.engine),
          // What runs nobody followed to their end left (their inputs too), a week after that.
          `find ${rq(`${target.dir}/runs`)} -mindepth 2 -maxdepth 2 -name exit -mtime +7 2>/dev/null | while IFS= read -r f; do rm -rf -- "\${f%/exit}"; done`,
        ]
      : []),
    'w=; umask 077',
    `mkdir -p ${rq(target.dir)} && chmod 700 ${rq(target.dir)} || exit 1`,
    // Inside that folder the copies are readable: an image's own user reads them through its
    // mounts, which do not pass through the folder above.
    'umask 022',
    `[ -d ${rq(`${target.dir}/${r.into}`)} ] || w=new`,
    `mkdir -p ${rq(`${target.dir}/${r.into}`)} && cd ${rq(`${target.dir}/${r.into}`)} || exit 1`,
    STAMP_OF,
    `e=${r.seed ? `$(cd ../${shQuote(r.seed)} 2>/dev/null && afd_s && echo "$d")` : ''}`,
    `afd_s; echo "afd-copy $d \${e:--} $w"`,
    'read -r how n || exit 1; [ "$how" != same ] || exit 0',
    // No stamp until all of it is there.
    `rm -rf ${STAMP} .afd-new && case $how in ` +
      `seed) find . -mindepth 1 -delete && cp -a ../${shQuote(r.seed ?? '')}/. . && rm -f ${STAMP} && [ "$e" = "$(cd ../${shQuote(r.seed ?? '')} && afd_s && echo "$d")" ];; ` +
      `full) mkdir .afd-new;; esac && ` +
      // What is gone here goes first, and what makes room for a file or a folder of its name.
      `head -c "$n" | xargs -0 -r rm -rf -- && ` +
      `if [ $how = full ]; then ` +
      // The files there stay until the new ones have arrived: a probe may read them. The folder
      // itself stays too, since a probe's container may have it mounted.
      `tar -xf - --no-same-owner -C .afd-new && ` +
      `find . -mindepth 1 -maxdepth 1 ! -name .afd-new -exec rm -rf {} + && ` +
      `find .afd-new -mindepth 1 -maxdepth 1 -exec mv -t . {} + && rmdir .afd-new; ` +
      `else tar -xf - --no-same-owner; fi && ` +
      `find . -mindepth 1 -type d -empty -delete && ` +
      `read -r d < .afd-done && rm .afd-done && c=$(afd_c) && echo "$d $c" > ${STAMP} || ` +
      `{ rm -rf .afd-new; exit 1; }`,
  ];
  return onHost(target.host, steps.join('; '));
}

/** The run's own copy is still the one made for it: nobody else has made another of it since. */
export const stampCheck = (root: string, digest: string) =>
  `{ read -r afd_d afd_c < ${rq(`${root}/${STAMP}`)}; } 2>/dev/null; [ "$afd_d" = ${shQuote(digest)} ] || ` +
  `{ echo "The copy of the files on this host was replaced before the run began: run it again" >&2; exit 1; }`;

/** Writes the connection's input to a file on the host, readable by the account alone. */
export function writeFileCommand(target: SshTarget, path: string, open = false, whole = false) {
  const dir = path.slice(0, path.lastIndexOf('/'));
  // AFD-346: `whole` writes a temporary file and moves it in: a reader never sees half of it.
  const to = whole ? `${path}.tmp` : path;
  const steps = [
    'umask 077',
    `mkdir -p ${rq(dir)}`,
    // A container's own user writes the run's events here; only the mount leads to the folder.
    ...(open ? [`chmod 777 ${rq(dir)}`] : []),
    `cat > ${rq(to)}`,
    ...(open ? [`chmod 644 ${rq(to)}`] : []),
    ...(whole ? [`mv -f ${rq(to)} ${rq(path)}`] : []),
  ];
  return onHost(target.host, steps.join(' && '));
}

/**
 * A folder of the run that an image's own user writes into (the events), open to all and sticky,
 * as the scenario runner makes it here (AFD-159).
 */
export function openDirCommand(target: SshTarget, dir: string) {
  return onHost(target.host, `mkdir -p ${rq(dir)} && chmod 1777 ${rq(dir)}`);
}

/**
 * Follows a file on the host from its first byte (or past `from` bytes). The file is made first,
 * open to the run that
 * appends to it (an image's own user): tail then follows it at once, where a file that appears
 * later is only found at tail's next look, a second or more into a short run.
 */
export function followCommand(target: SshTarget, path: string, from = 0) {
  const f = rq(path);
  return onHost(
    target.host,
    `{ : >> ${f}; chmod a+rw ${f}; } 2>/dev/null; echo ${SAYS}; exec tail -c +${from + 1} -F -s 0.2 ${f} 2>/dev/null`,
  );
}

/** The whole file, once the run is over. */
export function readFileCommand(target: SshTarget, path: string) {
  return onHost(target.host, `echo ${SAYS}; cat ${rq(path)} 2>/dev/null`);
}

/** A folder on the host as an archive on the connection's output (the catalog's dumps). */
export function fetchDirCommand(target: SshTarget, dir: string) {
  return onHost(target.host, `mkdir -p ${rq(dir)} && echo ${SAYS} && tar -cf - -C ${rq(dir)} .`);
}

export function removeCommand(target: SshTarget, path: string, run = false) {
  // AFD-564: not under a run that goes on. It reads its inputs there and says there how it ends.
  const goes = run
    ? `grep -qaE -- ${shQuote(ofRun(path))} /proc/[0-9]*/cmdline 2>/dev/null || `
    : '';
  return onHost(target.host, `${goes}rm -rf ${rq(path)}`);
}

/**
 * What the host has, one `key=value` a line: for the setup, and for the message when a run or the
 * probe cannot start there.
 */
export function checkCommand(host: string) {
  const script = [
    LOGIN_PROFILE,
    `echo ${SAYS}`,
    'echo "home=$HOME"',
    'echo "user=$(id -un)"',
    'echo "ansible=$(command -v ansible-playbook || true)"',
    'echo "python=$(command -v python3 || true)"',
    'echo "docker=$(command -v docker || true)"',
    'echo "podman=$(command -v podman || true)"',
    'echo "tar=$(command -v tar || true)"',
    'echo "base64=$(command -v base64 || true)"',
  ].join('; ');
  return onHost(host, script);
}

export interface HostFacts {
  home?: string;
  user?: string;
  ansible?: string;
  python?: string;
  docker?: string;
  podman?: string;
  tar?: string;
  base64?: string;
}

export function parseHostFacts(text: string): HostFacts {
  const out: Record<string, string> = {};
  for (const line of (saidBy(text) ?? '').split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0 && line.slice(at + 1).trim())
      out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out as HostFacts;
}

/** What is missing on the host for this environment to work, in words; empty when nothing is. */
export function hostProblems(facts: HostFacts, container: boolean, engine = 'docker'): string[] {
  const out: string[] = [];
  if (!facts.tar) out.push('tar is not installed there (the files are copied with it)');
  if (!facts.base64) out.push('base64 is not installed there (coreutils)');
  if (container) {
    if (!facts[engine as 'docker' | 'podman']) out.push(`${engine} is not installed there`);
  } else {
    if (!facts.ansible)
      out.push(
        'ansible-playbook is not on the PATH there: install ansible-core 2.19 or later (pipx install ansible-core), or set afd.environment.image to run in a container on the host',
      );
    if (!facts.python) out.push('python3 is not installed there');
  }
  return out;
}

/** ADR-0040 §2: how long a relay or a one-shot request waits for the run's answer (seconds). */
export const ANSWER_WAIT_S = 30;

/** The wait for answer-<n>.json, then its text on the output (or an error answer), in sh. */
function answerScript(n: string, waitS: number): string {
  const ticks = Math.max(1, Math.round(waitS / 0.02));
  return [
    `i=0; while [ ! -f "answer-${n}.json" ] && [ "$i" -lt ${ticks} ]; do sleep 0.02; i=$((i+1)); done`,
    `if [ -f "answer-${n}.json" ]; then cat "answer-${n}.json"; rm -f "answer-${n}.json";` +
      ` else rm -f "request-${n}.json"; printf '%s' '{"error":"The run did not answer"}'; fi`,
  ].join('; ');
}

/**
 * ADR-0040 §2 (AFD-370): a debug run's requests over one kept-open ssh channel. Each request is
 * two lines on the input (its number, its JSON); the relay writes request-<n>.json whole in the run
 * folder, waits for answer-<n>.json and prints `afd-says <n> <answer JSON>` as one line. POSIX sh only: an
 * SSH host has no Python of its own when its runs go in a container.
 */
export function relayCommand(target: SshTarget, runDir: string, waitS = ANSWER_WAIT_S) {
  const dir = remotePaths(target, runDir).run as string;
  const script = [
    `cd ${rq(dir)} || exit 1`,
    'umask 022',
    'while IFS= read -r n && IFS= read -r req; do',
    `case "$n" in ''|*[!0-9]*) continue;; esac`,
    `printf '%s\n' "$req" > "request-$n.json.tmp" && mv -f "request-$n.json.tmp" "request-$n.json"`,
    `printf '${SAYS} %s ' "$n"; ${answerScript('$n', waitS)}; printf '\n'`,
    'done',
  ].join('\n');
  return onHost(target.host, script);
}

/** The relay's fallback: one ssh per request, the request on its input, the answer on its output. */
export function askCommand(target: SshTarget, runDir: string, n: number, waitS = ANSWER_WAIT_S) {
  const dir = remotePaths(target, runDir).run as string;
  const file = `request-${n}.json`;
  return onHost(
    target.host,
    `echo ${SAYS}; cd ${rq(dir)} && umask 022 && cat > ${file}.tmp && mv -f ${file}.tmp ${file} && ${answerScript(String(n), waitS)}`,
  );
}
