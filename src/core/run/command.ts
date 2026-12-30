// Command lines for the probe session and for flow runs in an environment (ADR-0005, ADR-0009).
// Pure: the host supplies paths; container paths are fixed so generated code and events map back,
// and a WSL distribution sees this machine's drives under /mnt (AFD-75).
import { SECRET } from '../import/secrets';
import type { Environment } from './environment';
import {
  LOGIN_PROFILE,
  ofRun,
  onHost,
  readFromInput,
  remotePaths,
  rq,
  shQuote,
  stampCheck,
} from './ssh';
import { STEP_CONTROL } from './step';

export { shQuote };

export const CONTAINER = {
  root: '/work',
  probe: '/afd',
  run: '/afd-run',
  /** The catalog cache in global storage, read-write (M5). */
  cache: '/afd-cache',
} as const;

export interface ProcessSpec {
  command: string;
  args: string[];
  /** Extra environment for the spawned process (values never appear in args). */
  env: Record<string, string>;
  cwd?: string;
  /**
   * AFD-131: what ends the work this process started beyond itself. Killing the docker or podman
   * client leaves its container running (the shell inside is PID 1 and ignores SIGTERM), so a
   * stopped run, a timed-out scenario or a hung probe call also removes the container by name.
   */
  stop?: { command: string; args: string[] };
  /**
   * AFD-247: variables of `env` that go to the process on its input instead (one base64 line
   * each, in this order): ssh passes no environment to the host, and they are never arguments.
   */
  input?: string[];
  /**
   * AFD-418: the run's temporary folder on this machine (TMPDIR and Ansible's local temp point
   * into it), removed after a stop ends the processes: Ansible removes its files only when a task
   * ends, and they hold the module's arguments, a script step's inputs among them.
   */
  temp?: string;
  /**
   * What tells how the run goes when its process ended without saying it: prints a line
   * `afd-run exit <code>`, `afd-run gone` or `afd-run going`; a container's client on this machine,
   * which cannot say `gone`, prints nothing then.
   */
  look?: { command: string; args: string[] };
  /**
   * The folder on this machine where a stop leaves `stop`, which a run that is only starting then
   * looks for, and where the run leaves its exit code in `exit`. An SSH host has its own.
   */
  marks?: string;
}

const containerStop = (env: Extract<Environment, { kind: 'container' }>, name: string) => ({
  command: env.engine,
  args: ['rm', '-f', name],
});

/**
 * A pattern (ERE) for a run's shell, by its name, and for its ansible-playbook, which goes on when
 * the shell was killed. It does not match the command line it is itself in.
 */
const seen = (name: string, runDir: string) => `[${name[0]}]${name.slice(1)}|${ofRun(runDir)}`;

/** Prints the processes whose command line has the pattern `$1`. */
const NAMED = 'grep -laE -- "$1" /proc/[0-9]*/cmdline 2>/dev/null';

/**
 * AFD-131: ends a run in WSL or on an SSH host. Killing wsl.exe or ssh leaves ansible-playbook
 * running there, so the run's shell carries its name as `$0`, and this finds it and every process
 * under it. Not by process group: in WSL 1 the shells of separate `wsl -e` sessions can share one,
 * and this shell or another run would go with it.
 * All of them are held first, parents before what they start, and only then told to end: a shell
 * whose `sleep` ended before it went on to its next command. What is left after 5 seconds is
 * killed; exit 3: something of another user's (`become`) is still there.
 * AFD-418: the run's trap also removes its temporary folder. Ansible's own temp folders the
 * modules run from (`ansible-tmp-*`, which hold their arguments) are read from each process's
 * command line before it is ended and removed once all are, as `endTree` does on this machine.
 */
const STOP_RUN = [
  `a=" "; h() { for p in "$@"; do a="$a$p "; kill -STOP "$p"; done; } 2>/dev/null`,
  `h $(${NAMED} | sed 's#^/proc/##;s#/.*##')`,
  // pid, parent of each process: the command name between may hold anything.
  `while b=$a; h $(cat /proc/[0-9]*/stat 2>/dev/null | sed -n 's/^\\([0-9]*\\) (.*) [A-Za-z] \\([0-9]*\\) .*/\\1 \\2/p' | ` +
    `while read -r p q; do case "$a" in *" $p "*) ;; *" $q "*) echo "$p";; esac; done); [ "$a" != "$b" ]; do :; done`,
  `d=$(for p in $a; do tr '\\0' '\\n' < "/proc/$p/cmdline"; done 2>/dev/null | sed -n 's#^\\(/.*/ansible-tmp-[^/ ]*\\)/[^ ]*$#\\1#p' | sort -u)`,
  '{ kill -TERM $a; kill -CONT $a; } 2>/dev/null',
  'i=0',
  `while r=; for p in $a; do case "$(sed 's/.*) \\(.\\).*/\\1/' "/proc/$p/stat" 2>/dev/null)" in ""|Z|X) ;; *) r="$r $p";; esac; done; [ "$r" ]; do ` +
    `[ $i != 50 ] || kill -KILL $r 2>/dev/null; [ $i -lt 60 ] || exit 3; i=$((i+1)); sleep 0.1; done`,
  `printf '%s\\n' "$d" | while IFS= read -r p; do [ -z "$p" ] || rm -rf -- "$p"; done`,
].join('; ');

/** `ps` where there is no /proc (macOS). */
const LOOK = `g=$(${NAMED} || ps -Aww -o args= 2>/dev/null | grep -E -- "$1"); [ "$g" ] && echo afd-run going || echo afd-run gone`;

const wslDo = (
  env: Extract<Environment, { kind: 'wsl' }>,
  script: string,
  what: string,
  pattern: string,
) => ({
  command: 'wsl.exe',
  args: [...(env.distro ? ['-d', env.distro] : []), '-e', 'sh', '-c', script, what, pattern],
});

export interface Paths {
  /** Repository root on this machine. */
  root: string;
  /** Folder with afd_probe/ and callback_plugins/. */
  probe: string;
  /** Catalog cache folder; the probe writes collection dumps there (M5). */
  cache?: string;
}

const join = (a: string, b: string) => `${a.replace(/[\\/]+$/, '')}/${b}`;

/**
 * AFD-463: the run's temporary folder. In WSL it is the distribution's own /tmp, not the run's
 * folder on this machine's drive (/mnt/c...): ansible-core's controller binds a Unix socket in
 * TMPDIR at start, which WSL 1 cannot make on a Windows drive ("Local RPC server did not start").
 * Named by the run's folder, not the run's process name, so STOP_RUN's search never matches it.
 */
const tempIn = (env: Environment, runDir: string): string =>
  env.kind === 'wsl'
    ? `/tmp/afd-tmp-${runDir
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .pop()}`
    : join(runDir, 'tmp');

/**
 * AFD-511: ansible-core 2.21 binds Unix sockets in TMPDIR at start, whose whole path has room for
 * about 100 characters: with a longer folder it ends with "Local RPC server did not start" (76 to
 * 79 characters on Linux with a new Python, any longer one with an older, fewer on macOS). So a long
 * TMPDIR is reached through a link with a short name. The files stay in the run's own folder, which
 * is removed whatever ends the run. `afd_link` is the link's folder (owner-only), emptied first so a
 * variable of that name in the user's environment is never what the trap removes.
 */
const SHORT_TMPDIR =
  `if [ \${#TMPDIR} -ge 60 ]; then afd_link=$(mktemp -d /tmp/afd-XXXXXX) && ` +
  `ln -s "$TMPDIR" "$afd_link/t" && export TMPDIR="$afd_link/t"; true; fi`;

/**
 * A Windows path as WSL sees it (AFD-75): `C:\x` is `/mnt/c/x`, and a path inside a distribution
 * (`\\wsl$\Ubuntu\home`, `\\wsl.localhost\Ubuntu\home`) is `/home`. Anything else stays as it is.
 */
export function wslPath(path: string): string {
  const p = path.replaceAll('\\', '/');
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(p);
  if (drive) return `/mnt/${drive[1]?.toLowerCase()}${(drive[2] ?? '').replace(/\/+$/, '')}`;
  const inside = /^\/\/(?:wsl\$|wsl\.localhost)\/[^/]+(\/.*)?$/i.exec(p);
  if (inside) return inside[1] ?? '/';
  return p;
}

/** The repository, probe, run and cache folders as the environment sees them. */
export function insidePaths(
  env: Environment,
  paths: { root: string; probe: string; run?: string; cache?: string },
): { root: string; probe: string; run?: string; cache?: string } {
  if (env.kind === 'container')
    return {
      root: CONTAINER.root,
      probe: CONTAINER.probe,
      run: CONTAINER.run,
      cache: CONTAINER.cache,
    };
  if (env.kind === 'wsl')
    return {
      root: wslPath(paths.root),
      probe: wslPath(paths.probe),
      run: paths.run && wslPath(paths.run),
      cache: paths.cache && wslPath(paths.cache),
    };
  if (env.kind === 'ssh') {
    // AFD-247: in a container on the host the mounts are the usual ones; else the copies there.
    if (env.container)
      return {
        root: CONTAINER.root,
        probe: CONTAINER.probe,
        run: CONTAINER.run,
        cache: CONTAINER.cache,
      };
    const there = remotePaths(env, paths.run, paths);
    return { root: there.root, probe: there.probe, run: there.run, cache: there.cache };
  }
  return paths;
}

/**
 * `wsl.exe` up to the command it runs: the distribution, the folder to start in, and `-e`, which
 * passes the words as they are (after `--` the default shell parses them again, so `$x` in our
 * scripts would expand too early).
 */
function wslArgs(env: Extract<Environment, { kind: 'wsl' }>, cwd: string): string[] {
  return [...(env.distro ? ['-d', env.distro] : []), '--cd', cwd, '-e'];
}

/**
 * The login PATH (pipx puts ansible in ~/.local/bin) without a login shell's output, which would
 * garble the probe's protocol on stdout.
 */
const WSL_PROFILE = LOGIN_PROFILE;

/**
 * `$p`: the interpreter on ansible-playbook's #! line, else python3. Used unquoted, so a line like
 * `/usr/bin/env python3` stays two words.
 */
const WSL_ANSIBLE_PYTHON = `p=$(sed -n '1s/^#! *//p' "$(command -v ansible-playbook)" 2>/dev/null); [ -n "$p" ] || p=python3`;

/** AFD-247: the same stop on the host. Its mark is first: a run that begins just now sees it. */
const sshStop = (host: string, name: string, find: string, marks: string, engine?: string) =>
  onHost(
    host,
    `: > ${rq(`${marks}/stop`)}; ` +
      (engine
        ? `${engine} rm -f ${shQuote(name)}`
        : `sh -c ${shQuote(STOP_RUN)} afd-stop ${shQuote(find)}`),
  );

/** Looked at in this order: a run writes its exit code before its process is gone. */
const sshLook = (host: string, name: string, find: string, marks: string, engine?: string) =>
  onHost(
    host,
    `set -- ${shQuote(find)}; g=$(${engine ? `${engine} ps -q -f ${shQuote(`name=^${name}$`)}` : NAMED}); ` +
      `cd ${rq(marks)} 2>/dev/null || { echo afd-run gone; exit; }; ` +
      `if [ -s exit ]; then echo "afd-run exit $(cat exit)"; elif [ "$g" ]; then echo afd-run going; else echo afd-run gone; fi`,
  );

/** AFD-247: `docker run` words for a container on the host, over the copies there. */
function remoteContainer(
  env: Extract<Environment, { kind: 'ssh' }>,
  paths: Paths,
  name: string,
): string[] {
  const there = remotePaths(env, undefined, paths);
  const words = ['run', '--rm', '--name', name, '-v', `${there.root}:${CONTAINER.root}:ro`];
  words.push('-v', `${there.probe}:${CONTAINER.probe}:ro`, '-w', CONTAINER.root);
  return words;
}

function containerBase(
  env: Extract<Environment, { kind: 'container' }>,
  paths: Paths,
  name: string,
) {
  const args = ['run', '--rm', '--name', name, '-v', `${paths.root}:${CONTAINER.root}:ro`];
  args.push('-v', `${paths.probe}:${CONTAINER.probe}:ro`, '-w', CONTAINER.root);
  for (const m of env.mounts)
    args.push('-v', `${m.src}:${m.dest}${m.options ? `:${m.options}` : ''}`);
  return args;
}

export function probeProcess(env: Environment, paths: Paths, name: string): ProcessSpec {
  const tail = ['-m', 'afd_probe', 'serve', '--root'];
  if (env.kind === 'container') {
    const args = containerBase(env, paths, name);
    args.splice(1, 0, '-i');
    if (paths.cache) args.push('-v', `${paths.cache}:${CONTAINER.cache}`);
    args.push('-e', `PYTHONPATH=${CONTAINER.probe}`, '-e', 'PYTHONDONTWRITEBYTECODE=1');
    args.push(...env.options, env.image, 'python3', ...tail, CONTAINER.root);
    return { command: env.engine, args, env: {}, stop: containerStop(env, name) };
  }
  if (env.kind === 'ssh') {
    // AFD-247: the probe over the copies on the host; its input and output are the connection's.
    const there = remotePaths(env, undefined, paths);
    if (env.container) {
      const c = env.container;
      const words = remoteContainer(env, paths, name);
      words.splice(1, 0, '-i');
      words.push('-v', `${there.cache}:${CONTAINER.cache}`);
      words.push('-e', `PYTHONPATH=${CONTAINER.probe}`, '-e', 'PYTHONDONTWRITEBYTECODE=1');
      words.push(...c.options, c.image, 'python3', ...tail, CONTAINER.root);
      const script = `mkdir -p ${rq(there.cache)} && exec ${c.engine} ${words.map(rq).join(' ')}`;
      return {
        ...onHost(env.host, script),
        env: {},
        stop: onHost(env.host, `${c.engine} rm -f ${shQuote(name)}`),
      };
    }
    const python = env.python ? rq(env.python) : '$p';
    const vars = `PYTHONPATH=${rq(there.probe)} PYTHONDONTWRITEBYTECODE=1`;
    const serve = `mkdir -p ${rq(there.cache)} && cd ${rq(there.root)} && exec env ${vars} ${python} ${[...tail, there.root].map(rq).join(' ')}`;
    const script = [LOGIN_PROFILE, ...(env.python ? [] : [WSL_ANSIBLE_PYTHON]), serve].join('; ');
    return { ...onHost(env.host, script), env: {} };
  }
  if (env.kind === 'wsl') {
    // The variables are set inside the distribution; WSLENV is only for values from Windows.
    const inside = insidePaths(env, paths);
    const python = env.python ? shQuote(env.python) : '$p';
    const vars = `PYTHONPATH=${shQuote(inside.probe)} PYTHONDONTWRITEBYTECODE=1`;
    const serve = `exec env ${vars} ${python} ${[...tail, inside.root].map(shQuote).join(' ')}`;
    const script = [WSL_PROFILE, ...(env.python ? [] : [WSL_ANSIBLE_PYTHON]), serve].join('; ');
    return {
      command: 'wsl.exe',
      args: [...wslArgs(env, inside.root), 'sh', '-c', script],
      env: {},
    };
  }
  return {
    command: env.python,
    args: [...tail, paths.root],
    env: { PYTHONPATH: paths.probe, PYTHONDONTWRITEBYTECODE: '1' },
    cwd: paths.root,
  };
}

export interface RunRequest {
  /** One line said first in the run's output. */
  note?: string;
  /** Root playbook, relative to the repository root (forward slashes). */
  playbook: string;
  /** Inventory relative to the repository root; empty = ansible.cfg default. */
  inventory?: string;
  check: boolean;
  /** Folder for vars.json and events.jsonl on this machine. */
  runDir: string;
  /** Ask Ansible for the vault password through AFD_VAULT_PASSWORD (set by the caller). */
  vault: boolean;
  /** Secret inputs travel as JSON in AFD_SECRET_VARS (set by the caller), never in vars.json. */
  secrets?: boolean;
  /** Use <root>/ansible.cfg explicitly (Docker Desktop mounts are world-writable). */
  hasConfig: boolean;
  /**
   * AFD-126: use the empty ansible.cfg the caller wrote in the run folder, so no repository, user
   * or system config applies. Ansible reads ./ansible.cfg from the working directory (the
   * repository) when ANSIBLE_CONFIG names no existing file, and its plugin paths are code.
   */
  emptyConfig?: boolean;
  /**
   * AFD-141: the callbacks the repository's config enables, and where they live (the probe's
   * `run_config`, paths as the environment sees them). Ours is added to them instead of replacing
   * them, so an audit callback an organisation requires keeps running.
   */
  callbacks?: RepositoryConfig;
  /**
   * AFD-159: a folder inside runDir for events.jsonl, the only one an image's own user writes to
   * (a scenario run keeps the rest of its folder to its owner).
   */
  eventsDir?: string;
  /**
   * AFD-341: record the values of each step's inputs per host (redacted, size-limited); false
   * turns it off (AFD_RECORD_INPUTS=0: the generated task is skipped, the callback records none).
   */
  recordInputs?: boolean;
  /**
   * AFD-346 (ADR-0039): a step-by-step run: our afd_step strategy pauses before each step and
   * reads the driver's control.json in the run folder; a pause nobody answers ends after
   * `timeoutS`. `inside`: the step a later approval segment starts inside (it paused in the
   * segment before). Absent: no strategy variable is set and the run is as every run.
   * `debug` (ADR-0040): a debug run (AFD_DEBUG=1): variables, evaluate, conditions, pause on
   * failure.
   */
  step?: { timeoutS: number; inside?: string; debug?: boolean };
  /**
   * The run ends before its first play when Ansible could not read its inventory to the end (our
   * callback afd_inventory), and says which names of this file in runDir the inventory lacks.
   */
  wanted?: string;
}

/**
 * What a run keeps of the repository's Ansible config (the probe's `run_config`, paths as the
 * environment sees them): the callbacks it enables (AFD-141) and, AFD-291, its module, module_utils
 * and plugin paths and enabled vars plugins, which the run's own variables would replace.
 */
export interface RepositoryConfig {
  enabled: string[];
  paths: string[];
  /** By folder name (`library`, `filter_plugins`, ...): the paths the config gives. */
  plugins?: Record<string, string[]>;
  varsEnabled?: string[];
}

/**
 * AFD-291: the repository's own folders a playbook next to them would get, and the variable that
 * sets each. Generated playbooks run from flows/<key>/generated, so a run adds them by hand.
 */
const REPO_FOLDERS: [folder: string, variable: string][] = [
  ['library', 'ANSIBLE_LIBRARY'],
  ['module_utils', 'ANSIBLE_MODULE_UTILS'],
  ['action_plugins', 'ANSIBLE_ACTION_PLUGINS'],
  ['filter_plugins', 'ANSIBLE_FILTER_PLUGINS'],
  ['lookup_plugins', 'ANSIBLE_LOOKUP_PLUGINS'],
  ['test_plugins', 'ANSIBLE_TEST_PLUGINS'],
];

/** Callback names and plugin folders that can go into a comma or colon list as they are. */
const CALLBACK_NAME = /^[\w.]+$/;
const pluginPath = (p: string) => p !== '' && !/[:\n\r]/.test(p);

/**
 * Run inputs split in two: secret ones never reach vars.json. AFD-442: `isSecret` is the flow's
 * own word on each input (`flowInputSecret`); without it, the name decides (the import's rule).
 */
export function splitInputs(
  inputs: Record<string, unknown>,
  isSecret: (name: string) => boolean = (name) => SECRET.test(name),
): {
  plain: Record<string, unknown>;
  secret: Record<string, unknown>;
} {
  const plain: Record<string, unknown> = {};
  const secret: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(inputs)) (isSecret(k) ? secret : plain)[k] = v;
  return { plain, secret };
}

/** Environment variables every run gets: our event callback and quiet routing groups. */
function runEnv(
  probeDir: string,
  runDir: string,
  root: string,
  config: Pick<
    RunRequest,
    'hasConfig' | 'emptyConfig' | 'callbacks' | 'eventsDir' | 'recordInputs' | 'step' | 'wanted'
  >,
) {
  const ours = join(probeDir, 'callback_plugins');
  // AFD-141: these variables replace ansible.cfg's values, so the repository's go first.
  const theirs = config.emptyConfig ? undefined : config.callbacks;
  const enabled = [
    ...(theirs?.enabled ?? []).filter((n) => CALLBACK_NAME.test(n)),
    'afd_events',
    ...(config.wanted ? ['afd_inventory'] : []),
  ];
  const plugins = [...(theirs?.paths ?? []).filter(pluginPath), ours];
  const env: Record<string, string> = {
    ANSIBLE_CALLBACK_PLUGINS: [...new Set(plugins)].join(':'),
    ANSIBLE_CALLBACKS_ENABLED: [...new Set(enabled)].join(','),
    AFD_EVENTS: join(config.eventsDir ? join(runDir, config.eventsDir) : runDir, 'events.jsonl'),
    ANSIBLE_HOST_PATTERN_MISMATCH: 'ignore',
    ANSIBLE_FORCE_COLOR: '1',
  };
  if (config.wanted) env.AFD_WANTED = join(runDir, config.wanted);
  if (config.recordInputs === false) env.AFD_RECORD_INPUTS = '0';
  if (config.step) {
    env.ANSIBLE_STRATEGY = 'afd_step';
    // The repository's strategy folders stay found (its config's, then its root's), ours last.
    const known = theirs?.plugins;
    const strategies = known
      ? [...(known.strategy_plugins ?? []).filter(pluginPath), join(root, 'strategy_plugins')]
      : [];
    env.ANSIBLE_STRATEGY_PLUGINS = [
      ...new Set([...strategies, join(probeDir, 'strategy_plugins')]),
    ].join(':');
    env.AFD_STEP_CONTROL = join(runDir, STEP_CONTROL);
    env.AFD_STEP_TIMEOUT = String(config.step.timeoutS);
    if (config.step.inside && /^[0-9A-Za-z]+$/.test(config.step.inside))
      env.AFD_STEP_INSIDE = config.step.inside;
    if (config.step.debug) env.AFD_DEBUG = '1';
  }
  if (config.emptyConfig) env.ANSIBLE_CONFIG = join(runDir, 'ansible.cfg');
  else if (config.hasConfig) env.ANSIBLE_CONFIG = join(root, 'ansible.cfg');
  // AFD-291: the repository's library/, module_utils/ and plugin folders, after the ones its config
  // gives, and its root group_vars/host_vars through our vars plugin. Only when the config is
  // known: these variables replace its values. Not with the empty config: plugins are code.
  if (theirs?.plugins) {
    const list = (paths: string[] | undefined, own: string) =>
      [...new Set([...(paths ?? []).filter(pluginPath), own])].join(':');
    for (const [folder, variable] of REPO_FOLDERS)
      env[variable] = list(theirs.plugins[folder], join(root, folder));
    // AFS-210: the repository's top roles/ too, as next to a playbook at its root; only from a
    // probe that says the config's roles_path (an older one says nothing: the path is left alone).
    if (theirs.plugins.roles)
      env.ANSIBLE_ROLES_PATH = list(theirs.plugins.roles, join(root, 'roles'));
    // AFD-397: the same for collections: the repository's top collections/ (which holds
    // ansible_collections/), after the config's collections_path; only from a probe that says it.
    if (theirs.plugins.collections)
      env.ANSIBLE_COLLECTIONS_PATH = list(theirs.plugins.collections, join(root, 'collections'));
    env.ANSIBLE_VARS_PLUGINS = list(theirs.plugins.vars_plugins, join(probeDir, 'vars_plugins'));
    const enabled = (theirs.varsEnabled ?? []).filter((n) => CALLBACK_NAME.test(n));
    env.ANSIBLE_VARS_ENABLED = [
      ...new Set([...(enabled.length ? enabled : ['host_group_vars']), 'afd_repo_vars']),
    ].join(',');
    env.AFD_REPO_ROOT = root;
  }
  return env;
}

/**
 * `ansible-playbook` for a run. Secret inputs ($AFD_SECRET_VARS) and the vault password
 * ($AFD_VAULT_PASSWORD) come in variables only (AFD-29) and go into temporary files inside the
 * environment, owner-only, that live as long as the run.
 * AFD-138:
 * - a trap removes the files on every exit, also when the run is stopped or the terminal closed;
 * - both variables are unset once written, so ansible-playbook and what it starts (local tasks,
 *   inventory scripts, lookup('env')) never see them;
 * - the vault password file is a script that `cat`s the password file, so the password is never
 *   parsed by a shell (dash's echo turned `\c` and `\n` in it into other characters).
 * AFD-139: AFD_SECRETS_FILE and AFD_VAULT_FILE name those files for the event callback, which
 * leaves their values out of every event it writes.
 */
export function runProcess(
  env: Environment,
  paths: Paths,
  request: RunRequest,
  name: string,
): ProcessSpec {
  const inContainer = env.kind === 'container';
  const inside = insidePaths(env, { ...paths, run: request.runDir });
  const root = inside.root;
  const runDir = inside.run ?? request.runDir;
  const probeDir = inside.probe;
  const words = ['ansible-playbook'];
  if (request.inventory) words.push('-i', request.inventory);
  words.push('-e', `@${join(runDir, 'vars.json')}`);
  if (request.secrets) words.push('-e', '@"$sv"');
  if (request.check) words.push('--check');
  if (request.vault) words.push('--vault-password-file', '"$vp"');
  words.push(request.playbook);
  const raw = new Set(['"$vp"', '@"$sv"']);
  // AFD-247: on an SSH host the paths start at its home folder, expanded there.
  const q = env.kind === 'ssh' && !env.container ? rq : shQuote;
  const line = words.map((w) => (raw.has(w) ? w : q(w))).join(' ');
  const setup: string[] = [];
  const temps: string[] = [];
  // AFD-418: outside a container (which a stop removes) the run's temporary files go to a folder
  // of its own, removed on every exit, so a stopped run leaves none of them behind.
  const own = !inContainer && !(env.kind === 'ssh' && env.container);
  if (own) {
    setup.push('afd_link=', 'mkdir -p "$TMPDIR"', SHORT_TMPDIR);
    temps.push('"$ANSIBLE_LOCAL_TEMP"', '"$afd_link"');
  }
  if (request.vault) {
    setup.push(
      `pw=$(mktemp) && printf '%s\\n' "$AFD_VAULT_PASSWORD" > "$pw" && unset AFD_VAULT_PASSWORD`,
      `vp=$(mktemp) && printf '#!/bin/sh\\ncat "%s"\\n' "$pw" > "$vp" && chmod 700 "$vp"`,
      'export AFD_VAULT_FILE="$pw"',
    );
    temps.push('"$pw"', '"$vp"');
  }
  if (request.secrets) {
    setup.push(
      `sv=$(mktemp) && printf '%s' "$AFD_SECRET_VARS" > "$sv" && unset AFD_SECRET_VARS`,
      'export AFD_SECRETS_FILE="$sv"',
    );
    temps.push('"$sv"');
  }
  // EXIT runs on every exit; the signal traps turn a stop into an exit, so EXIT runs then too. The
  // exit code stays beside the events: a connection or a client that broke cannot say it.
  const marks = `"\${AFD_EVENTS%/*}"`;
  const clean = temps.length ? `rm -rf ${temps.join(' ')}; ` : '';
  const trap = `trap 'c=$?; ${clean}{ echo $c > ${marks}/exit; } 2>/dev/null' EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM`;
  const note = request.note ? `echo ${shQuote(request.note)}; ` : '';
  const find = seen(name, request.runDir);
  const script = `${trap}; [ ! -e ${marks}/stop ] || exit 143; ${note}${[...setup, line].join(' && ')}`;
  const here = request.eventsDir ? join(request.runDir, request.eventsDir) : request.runDir;
  const variables = runEnv(probeDir, runDir, root, request);
  if (own) variables.TMPDIR = variables.ANSIBLE_LOCAL_TEMP = tempIn(env, runDir);
  if (inContainer) {
    const args = containerBase(env, paths, name);
    args.push('-v', `${request.runDir}:${CONTAINER.run}`);
    for (const [k, v] of Object.entries(variables)) args.push('-e', `${k}=${v}`);
    if (request.vault) args.push('-e', 'AFD_VAULT_PASSWORD');
    if (request.secrets) args.push('-e', 'AFD_SECRET_VARS');
    args.push(...env.options, env.image, 'sh', '-c', script);
    return {
      command: env.engine,
      args,
      env: {},
      stop: containerStop(env, name),
      look: {
        command: env.engine,
        args: ['ps', '--format', 'afd-run going', '-f', `name=^${name}$`],
      },
      marks: here,
    };
  }
  if (env.kind === 'ssh') {
    // AFD-247: ssh passes no environment, so the secrets come on the connection's input.
    const input = [
      ...(request.vault ? ['AFD_VAULT_PASSWORD'] : []),
      ...(request.secrets ? ['AFD_SECRET_VARS'] : []),
    ];
    const there = remotePaths(env, request.runDir, paths);
    const at = request.eventsDir ? join(there.run as string, request.eventsDir) : `${there.run}`;
    const first = [
      ...(input.length ? [readFromInput(input)] : []),
      // A stopped run's folder is gone when its command arrives late.
      `{ [ -d ${rq(at)} ] || exit 143; }`,
      ...(env.stamp ? [`{ ${stampCheck(there.root, env.stamp)}; }`] : []),
    ];
    const ends = {
      stop: sshStop(env.host, name, find, at, env.container?.engine),
      look: sshLook(env.host, name, find, at, env.container?.engine),
    };
    if (env.container) {
      const c = env.container;
      const dockerWords = remoteContainer(env, paths, name);
      dockerWords.push('-v', `${there.run}:${CONTAINER.run}`);
      for (const [k, v] of Object.entries(variables)) dockerWords.push('-e', `${k}=${v}`);
      for (const n of input) dockerWords.push('-e', n);
      dockerWords.push(...c.options, c.image, 'sh', '-c', script);
      const run = `exec ${c.engine} ${dockerWords.map(rq).join(' ')}`;
      return {
        ...onHost(env.host, [...first, run].join(' && ')),
        env: {},
        ...ends,
        ...(input.length ? { input } : {}),
      };
    }
    const vars = Object.entries(variables).map(([k, v]) => rq(`${k}=${v}`));
    // The name is the shell's $0, which the stop finds it by, as for WSL.
    const run = `cd ${rq(root)} && exec env ${vars.join(' ')} sh -c ${shQuote(script)} ${shQuote(name)}`;
    return {
      ...onHost(env.host, `${LOGIN_PROFILE}; ${[...first, run].join(' && ')}`),
      env: {},
      ...ends,
      ...(input.length ? { input } : {}),
    };
  }
  if (env.kind === 'wsl') {
    // The secrets come from Windows in variables only: WSLENV passes just those names (AFD-29).
    const pass = [
      ...(request.vault ? ['AFD_VAULT_PASSWORD/u'] : []),
      ...(request.secrets ? ['AFD_SECRET_VARS/u'] : []),
    ];
    const vars = Object.entries(variables).map(([k, v]) => `${k}=${v}`);
    return {
      command: 'wsl.exe',
      // The name is the shell's $0, which STOP_RUN finds it by (AFD-131).
      args: [...wslArgs(env, root), 'env', ...vars, 'sh', '-c', `${WSL_PROFILE}; ${script}`, name],
      env: pass.length ? { WSLENV: pass.join(':') } : {},
      stop: wslDo(env, STOP_RUN, 'afd-stop', find),
      look: wslDo(env, LOOK, 'afd-look', find),
      marks: here,
      // The folder is inside the distribution: the trap and STOP_RUN remove it there.
    };
  }
  return {
    command: 'sh',
    args: ['-c', script],
    env: variables,
    cwd: paths.root,
    look: { command: 'sh', args: ['-c', LOOK, 'afd-look', find] },
    temp: join(request.runDir, 'tmp'),
    marks: here,
  };
}
