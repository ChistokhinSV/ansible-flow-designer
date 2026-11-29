// AFD-19: Set Up AI Assistants against a temporary home and repository. Writes are idempotent,
// keep what the user wrote (comments, other servers, hand-written tables, their own folders), back
// config files up once, and Remove takes back only what setup wrote.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findAgents, mcpJson, otherAgentGuide } from '../../../../src/node/ai/agents';
import {
  agentRegistrations,
  configLines,
  hostConfigs,
  registrationLines,
} from '../../../../src/node/ai/hostConfig';
import {
  AGENTS,
  type Agent,
  applySetup,
  CURSOR_WORKSPACE,
  type Env,
  type Launch,
  planMcp,
  planSetup,
  registration,
  removeSetup,
  type SkillFiles,
  staleRegistrations,
} from '../../../../src/node/ai/writers';

const LAUNCH: Launch = {
  command: 'C:\\Program Files\\VS Code\\Code.exe',
  args: ['C:\\Users\\someone\\AppData\\Roaming\\Code\\User\\globalStorage\\afd\\mcp\\mcp.js'],
  env: { ELECTRON_RUN_AS_NODE: '1' },
};
const SKILL: SkillFiles = {
  version: '0.15.0',
  files: { 'SKILL.md': '---\nname: ansible-flow\n---\nRules\n', 'references/ops.md': '# Ops\n' },
};

let home: string;
let repo: string;
let calls: string[][];
let registered: string | undefined;

function env(): Env {
  return {
    home,
    repo,
    claude: async (args) => {
      calls.push(args);
      if (args[1] === 'get')
        return registered ? { code: 0, out: registered } : { code: 1, out: 'No MCP server' };
      if (args[1] === 'remove') {
        registered = undefined;
        return { code: 0, out: '' };
      }
      registered = args.join(' ');
      return { code: 0, out: 'Added' };
    },
  };
}

const read = (...p: string[]) => readFileSync(join(...p), 'utf8');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'afd-home-'));
  repo = mkdtempSync(join(tmpdir(), 'afd-repo-'));
  calls = [];
  registered = undefined;
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

// Temp homes, many files and a fake CLI: in a loaded full-suite run a test took over 5 s (91 ms alone).
describe('AI assistant setup', { timeout: 20_000 }, () => {
  it('writes skill copies and registrations once; a second run changes nothing', async () => {
    mkdirSync(join(home, '.gemini'));
    writeFileSync(
      join(home, '.gemini', 'settings.json'),
      '{\n  // my theme\n  "theme": "dark",\n  "mcpServers": {\n    "other": {"command": "x"}\n  }\n}\n',
    );
    mkdirSync(join(home, '.codex'));
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      'model = "o4"\n\n[mcp_servers.other]\ncommand = "y"\n',
    );
    const agents = ['claude', 'codex', 'gemini'] as const;
    const items = await planSetup([...agents], 'repo', env(), LAUNCH, SKILL);
    expect(items.map((i) => `${i.agent} ${i.what} ${i.action}`)).toEqual([
      'claude skill create',
      'claude mcp create',
      'codex skill create',
      'codex mcp create',
      'gemini mcp create',
    ]);
    await applySetup(items, env(), LAUNCH, SKILL);

    expect(read(repo, '.claude/skills/ansible-flow/SKILL.md')).toBe(SKILL.files['SKILL.md']);
    expect(read(repo, '.agents/skills/ansible-flow/references/ops.md')).toBe('# Ops\n');
    const toml = parseToml(read(home, '.codex/config.toml')) as {
      model: string;
      mcp_servers: Record<
        string,
        { command: string; args: string[]; env?: Record<string, string> }
      >;
    };
    expect(toml.model).toBe('o4');
    expect(toml.mcp_servers.other?.command).toBe('y');
    expect(toml.mcp_servers['ansible-flow']).toEqual({
      command: LAUNCH.command,
      args: LAUNCH.args,
      env: LAUNCH.env,
    });
    const gemini = read(home, '.gemini/settings.json');
    expect(gemini).toContain('// my theme');
    expect(gemini).toContain('"other"');
    expect(gemini).toContain('"ELECTRON_RUN_AS_NODE": "1"');
    expect(calls.at(-1)).toEqual([
      'mcp',
      'add',
      '-s',
      'user',
      'ansible-flow',
      '-e',
      'ELECTRON_RUN_AS_NODE=1',
      '--',
      LAUNCH.command,
      ...LAUNCH.args,
    ]);
    // Backups keep the files as they were before the first change.
    expect(read(home, '.codex/config.toml.afd-backup')).toBe(
      'model = "o4"\n\n[mcp_servers.other]\ncommand = "y"\n',
    );
    expect(read(home, '.gemini/settings.json.afd-backup')).toContain('// my theme');

    const again = await planSetup([...agents], 'repo', env(), LAUNCH, SKILL);
    expect(again.map((i) => i.action)).toEqual(Array(5).fill('unchanged'));
    const codex = read(home, '.codex/config.toml');
    await applySetup(again, env(), LAUNCH, SKILL);
    expect(read(home, '.codex/config.toml')).toBe(codex);
  });

  it('a new version updates; edited copies are named; foreign folders and hand-written tables stay', async () => {
    await applySetup(
      await planSetup(['claude'], 'user', env(), LAUNCH, SKILL),
      env(),
      LAUNCH,
      SKILL,
    );
    writeFileSync(join(home, '.claude/skills/ansible-flow/SKILL.md'), 'my own rules\n');
    const next = { version: '0.16.0', files: { ...SKILL.files, 'examples.md': '# Examples\n' } };
    const items = await planSetup(['claude'], 'user', env(), LAUNCH, next);
    expect(items[0]).toMatchObject({
      action: 'update',
      note: 'you changed SKILL.md; it will be replaced',
    });

    mkdirSync(join(home, '.agents/skills/ansible-flow'), { recursive: true });
    writeFileSync(join(home, '.agents/skills/ansible-flow/SKILL.md'), 'not ours\n');
    mkdirSync(join(home, '.codex'));
    writeFileSync(
      join(home, '.codex/config.toml'),
      '[mcp_servers.ansible-flow]\ncommand = "mine"\n',
    );
    const codex = await planSetup(['codex'], 'user', env(), LAUNCH, SKILL);
    expect(codex.map((i) => i.action)).toEqual(['skip', 'skip']);
    await applySetup(codex, env(), LAUNCH, SKILL);
    expect(read(home, '.agents/skills/ansible-flow/SKILL.md')).toBe('not ours\n');
    expect(read(home, '.codex/config.toml')).toBe('[mcp_servers.ansible-flow]\ncommand = "mine"\n');
  });

  it('Remove takes back only what setup wrote', async () => {
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex/config.toml'), 'model = "o4"\n');
    mkdirSync(join(home, '.gemini'));
    writeFileSync(join(home, '.gemini/settings.json'), '{\n  // keep\n  "theme": "dark"\n}\n');
    const agents = ['claude', 'codex', 'gemini'] as const;
    await applySetup(
      await planSetup([...agents], 'user', env(), LAUNCH, SKILL),
      env(),
      LAUNCH,
      SKILL,
    );
    writeFileSync(join(home, '.claude/skills/ansible-flow/notes.md'), 'mine\n');

    const removed = await removeSetup([...agents], env());
    expect(removed.map((i) => `${i.agent} ${i.what}`).sort()).toEqual(
      [
        'claude mcp',
        'claude skill',
        'codex mcp',
        'codex skill',
        'gemini mcp',
        'gemini skill',
      ].sort(),
    );
    expect(read(home, '.claude/skills/ansible-flow/notes.md')).toBe('mine\n');
    expect(existsSync(join(home, '.claude/skills/ansible-flow/SKILL.md'))).toBe(false);
    expect(existsSync(join(home, '.agents/skills/ansible-flow'))).toBe(false);
    expect(read(home, '.codex/config.toml')).toBe('model = "o4"\n');
    const gemini = read(home, '.gemini/settings.json');
    expect(gemini).toContain('// keep');
    expect(gemini).not.toContain('ansible-flow');
    expect(registered).toBeUndefined();
    expect(await removeSetup([...agents], env())).toEqual([]);
  });

  it('AFD-20: OpenCode, ZCode, Copilot CLI and Cursor get one key each; shared skill folders are written once', async () => {
    mkdirSync(join(home, '.config/opencode'), { recursive: true });
    // A trailing comma and a comment, as OpenCode's own JSONC allows.
    writeFileSync(
      join(home, '.config/opencode/opencode.jsonc'),
      '{\n  // mine\n  "$schema": "https://opencode.ai/config.json",}',
    );
    mkdirSync(join(home, '.cursor'));
    writeFileSync(join(home, '.cursor/mcp.json'), '{ "mcpServers": { oops');
    const agents = ['opencode', 'zcode', 'copilot', 'cursor'] as const;
    const items = await planSetup([...agents], 'user', env(), LAUNCH, SKILL);
    expect(items.map((i) => `${i.agent} ${i.what} ${i.action}`)).toEqual([
      'opencode skill create',
      'opencode mcp create',
      'zcode mcp create',
      'copilot skill create',
      'copilot mcp create',
      'cursor skill create',
      'cursor mcp skip',
    ]);
    expect(items.map((i) => i.target.slice(home.length).replaceAll('\\', '/'))).toEqual([
      '/.agents/skills/ansible-flow',
      '/.config/opencode/opencode.jsonc',
      '/.agents/mcp.json',
      '/.copilot/skills/ansible-flow',
      '/.copilot/mcp-config.json',
      '/.claude/skills/ansible-flow',
      '/.cursor/mcp.json',
    ]);
    await applySetup(items, env(), LAUNCH, SKILL);

    const opencode = read(home, '.config/opencode/opencode.jsonc');
    expect(opencode).toContain('// mine');
    expect(parseJsonc(opencode).mcp['ansible-flow']).toEqual({
      type: 'local',
      command: [LAUNCH.command, ...LAUNCH.args],
      environment: LAUNCH.env,
      enabled: true,
    });
    expect(JSON.parse(read(home, '.agents/mcp.json')).mcpServers['ansible-flow']).toEqual({
      command: LAUNCH.command,
      args: LAUNCH.args,
      env: LAUNCH.env,
    });
    expect(JSON.parse(read(home, '.copilot/mcp-config.json')).mcpServers['ansible-flow']).toEqual({
      type: 'local',
      command: LAUNCH.command,
      args: LAUNCH.args,
      env: LAUNCH.env,
      tools: ['*'],
    });
    expect(read(home, '.cursor/mcp.json')).toBe('{ "mcpServers": { oops');
    expect(read(home, '.claude/skills/ansible-flow/SKILL.md')).toBe(SKILL.files['SKILL.md']);

    const again = await planSetup([...agents], 'user', env(), LAUNCH, SKILL);
    expect(again.filter((i) => i.action !== 'unchanged').map((i) => i.agent)).toEqual(['cursor']);

    const removed = await removeSetup([...agents], env());
    expect(removed.map((i) => `${i.agent} ${i.what}`)).toEqual([
      'opencode skill',
      'opencode mcp',
      'zcode mcp',
      'copilot skill',
      'copilot mcp',
      'cursor skill',
    ]);
    const left = read(home, '.config/opencode/opencode.jsonc');
    expect(left).toContain('"$schema"');
    expect(left).not.toContain('ansible-flow');
  });

  it('AFD-20: agents are found by program, extension, config folder or app; others get a guide', async () => {
    mkdirSync(join(home, '.codex'));
    mkdirSync(join(home, '.config/opencode'), { recursive: true });
    const local = join(repo, 'AppData');
    mkdirSync(join(local, 'Programs/ZCode'), { recursive: true });
    writeFileSync(join(local, 'Programs/ZCode/ZCode.exe'), '');
    const found = await findAgents({
      home,
      localAppData: local,
      platform: 'win32',
      onPath: async (name) => (name === 'gemini' ? 'C:\\tools\\gemini.cmd' : undefined),
      extensions: ['anthropic.claude-code'],
    });
    expect(Object.fromEntries(found)).toEqual({
      claude: 'VS Code extension anthropic.claude-code',
      codex: '~/.codex',
      gemini: 'gemini on PATH',
      opencode: '~/.config/opencode',
      zcode: 'ZCode app',
    });
    const guide = otherAgentGuide(LAUNCH);
    expect(guide).toContain(mcpJson(LAUNCH));
    expect(JSON.parse(mcpJson(LAUNCH)).mcpServers['ansible-flow'].env).toEqual(LAUNCH.env);
    expect(guide).toContain('ELECTRON_RUN_AS_NODE=1 "C:\\Program Files\\VS Code\\Code.exe"');
  });

  it('without the claude CLI the registration is shown as a command to run', async () => {
    const items = await planSetup(['claude'], 'user', { home }, LAUNCH, SKILL);
    expect(items[1]).toMatchObject({ action: 'skip' });
    expect(items[1]?.target).toBe(
      'claude mcp add -s user ansible-flow -e ELECTRON_RUN_AS_NODE=1 -- "C:\\Program Files\\VS Code\\Code.exe" C:\\Users\\someone\\AppData\\Roaming\\Code\\User\\globalStorage\\afd\\mcp\\mcp.js',
    );
  });
});

describe('AFD-173: agents built into VS Code forks', { timeout: 20_000 }, () => {
  it('Kiro, Antigravity IDE and Devin get their own MCP file and skill folder', async () => {
    const e: Env = { ...env(), platform: 'win32' };
    const agents = ['kiro', 'antigravity', 'devin'] as const;
    const items = await planSetup([...agents], 'user', e, LAUNCH, SKILL);
    await applySetup(items, e, LAUNCH, SKILL);
    for (const [file, skill] of [
      [join(home, '.kiro', 'settings', 'mcp.json'), join(home, '.kiro', 'skills')],
      [
        join(home, '.gemini', 'config', 'mcp_config.json'),
        join(home, '.gemini', 'config', 'skills'),
      ],
      [
        join(home, 'AppData', 'Roaming', 'devin', 'mcp_config.json'),
        join(home, '.codeium', 'windsurf', 'skills'),
      ],
    ] as const) {
      const entry = parseJsonc(readFileSync(file, 'utf8')).mcpServers['ansible-flow'];
      expect(entry, file).toMatchObject({
        command: LAUNCH.command,
        args: LAUNCH.args,
        env: LAUNCH.env,
      });
      // Kiro: the read-only tools approved from the start; edits still ask. AFD-398: not
      // flow_run_check and flow_run_inspect, which start Ansible or ask a run.
      if (file.includes('.kiro'))
        expect(entry.autoApprove).toEqual([
          'flow_list',
          'flow_describe',
          'flow_validate',
          'flow_reference',
          'source_outline',
          'flow_run_status',
        ]);
      expect(existsSync(join(skill, 'ansible-flow', 'SKILL.md')), skill).toBe(true);
    }
    const again = await planSetup([...agents], 'user', e, LAUNCH, SKILL);
    expect(again.every((i) => i.action === 'unchanged')).toBe(true);
    const removed = await removeSetup([...agents], e);
    expect(removed).toHaveLength(6);
  });

  it('Devin outside Windows: $XDG_CONFIG_HOME/devin, else ~/.config/devin', async () => {
    const linux: Env = { ...env(), platform: 'linux' };
    const [, mcp] = await planSetup(['devin'], 'user', linux, LAUNCH, SKILL);
    expect(mcp?.target).toBe(join(home, '.config', 'devin', 'mcp_config.json'));
    const xdg: Env = { ...linux, xdgConfig: join(home, 'cfg') };
    const [, mcp2] = await planSetup(['devin'], 'user', xdg, LAUNCH, SKILL);
    expect(mcp2?.target).toBe(join(home, 'cfg', 'devin', 'mcp_config.json'));
  });

  it('an update changes only our keys: the agent’s and the user’s toggles stay', async () => {
    const file = join(home, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(home, '.kiro', 'settings'), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          'ansible-flow': {
            command: 'old',
            args: ['old.js'],
            disabled: false,
            autoApprove: ['flow_list', 'flow_describe'],
          },
        },
      }),
    );
    const items = await planSetup(['kiro'], 'user', env(), LAUNCH, SKILL);
    expect(items.find((i) => i.what === 'mcp')?.action).toBe('update');
    await applySetup(items, env(), LAUNCH, SKILL);
    const entry = parseJsonc(readFileSync(file, 'utf8')).mcpServers['ansible-flow'];
    expect(entry).toEqual({
      command: LAUNCH.command,
      args: LAUNCH.args,
      env: LAUNCH.env,
      disabled: false,
      autoApprove: ['flow_list', 'flow_describe'],
    });
    // With our keys as they are, extra keys do not make it an update.
    const again = await planSetup(['kiro'], 'user', env(), LAUNCH, SKILL);
    expect(again.find((i) => i.what === 'mcp')?.action).toBe('unchanged');
  });

  it('a skill copy from a newer version is left alone (two editors on one machine)', async () => {
    await applySetup(
      await planSetup(['kiro'], 'user', env(), LAUNCH, { ...SKILL, version: '0.80.0' }),
      env(),
      LAUNCH,
      { ...SKILL, version: '0.80.0' },
    );
    const older = await planSetup(['kiro'], 'user', env(), LAUNCH, {
      version: '0.75.0',
      files: { 'SKILL.md': 'older\n' },
    });
    expect(older.find((i) => i.what === 'skill')?.action).toBe('unchanged');
  });

  it('Cursor’s entry passes the workspace as Cursor’s variable', async () => {
    await applySetup(
      await planSetup(['cursor'], 'user', env(), LAUNCH, SKILL),
      env(),
      LAUNCH,
      SKILL,
    );
    const entry = parseJsonc(read(home, '.cursor', 'mcp.json')).mcpServers['ansible-flow'];
    expect(entry.env).toEqual({ ...LAUNCH.env, AFD_MCP_ROOTS: CURSOR_WORKSPACE });
  });
});

// AFD-195: the publisher ID changed (afd-dev -> chistokhinsv) and the old ID's global storage went
// with the old extension, so every entry written before named an mcp.js that is gone. The setup
// record is per extension ID, so only the configs themselves tell.
describe('AFD-195: registrations of a server that is gone', { timeout: 20_000 }, () => {
  const storage = (id: string) =>
    join(home, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage', id, 'mcp', 'mcp.js');
  const OLD = 'afd-dev.ansible-flow-designer';
  const NEW = 'chistokhinsv.ansible-flow-designer';
  const launch = (server: string): Launch => ({ command: 'node', args: [server] });
  /** Registrations only, as an older version wrote them. */
  const write = async (agents: Agent[], l: Launch) =>
    applySetup(await Promise.all(agents.map((a) => planMcp(a, env(), l))), env(), l, SKILL);
  const files = () => ({ home, platform: 'win32' as const });

  it('finds entries of ours that start a missing or another ID’s mcp.js; repair rewrites just those', async () => {
    const server = storage(NEW);
    mkdirSync(join(server, '..'), { recursive: true });
    writeFileSync(server, '// the server\n');
    // Written by the old ID: its storage is gone.
    await write(['codex', 'zcode', 'copilot', 'opencode'], launch(storage(OLD)));
    // Copilot CLI's entry keeps a key of the user's through the repair.
    const copilot = join(home, '.copilot', 'mcp-config.json');
    writeFileSync(copilot, read(copilot).replace('"tools"', '"timeout": 5,\n      "tools"'));
    // Written by this ID: fine.
    await write(['gemini'], launch(server));
    // Claude Code: another ID's copy that is still there.
    mkdirSync(join(storage('other.ansible-flow-designer'), '..'), { recursive: true });
    writeFileSync(storage('other.ansible-flow-designer'), '// old\n');
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        numStartups: 3,
        mcpServers: {
          'ansible-flow': { type: 'stdio', ...launch(storage('other.ansible-flow-designer')) },
        },
      }),
    );
    // Written by the user: a build of their own that is not there. Never ours to change.
    const kiro = join(home, '.kiro', 'settings', 'mcp.json');
    mkdirSync(join(kiro, '..'), { recursive: true });
    const own = JSON.stringify(join(home, 'src', 'afd', 'dist', 'mcp.js'));
    const mine = `{\n  "mcpServers": {\n    "ansible-flow": {"command": "node", "args": [${own}]}\n  }\n}\n`;
    writeFileSync(kiro, mine);

    const stale = await staleRegistrations(AGENTS, files(), server);
    expect(stale.map((s) => `${s.agent} ${s.why}`)).toEqual([
      'claude elsewhere',
      'codex missing',
      'opencode missing',
      'zcode missing',
      'copilot missing',
    ]);
    expect(stale.find((s) => s.agent === 'codex')?.server).toBe(storage(OLD));
    expect(stale.find((s) => s.agent === 'opencode')?.server).toBe(storage(OLD));

    const gemini = read(home, '.gemini', 'settings.json');
    // What `claude mcp get` would say about the entry in ~/.claude.json.
    registered = `ansible-flow: node ${storage('other.ansible-flow-designer')}`;
    const agents = stale.map((s) => s.agent);
    const items = await Promise.all(agents.map((a) => planMcp(a, env(), launch(server))));
    expect(items.map((i) => `${i.agent} ${i.action}`)).toEqual(agents.map((a) => `${a} update`));
    await applySetup(items, env(), launch(server), { version: SKILL.version, files: {} });

    // Claude through its CLI (the fake one here does not write ~/.claude.json).
    expect(calls.at(-1)).toEqual([
      'mcp',
      'add',
      '-s',
      'user',
      'ansible-flow',
      '--',
      'node',
      server,
    ]);
    expect((await staleRegistrations(AGENTS, files(), server)).map((s) => s.agent)).toEqual([
      'claude',
    ]);
    expect((await registration('codex', files()))?.server).toBe(server);
    const entry = parseJsonc(read(copilot)).mcpServers['ansible-flow'];
    expect(entry).toMatchObject({ args: [server], timeout: 5, tools: ['*'] });
    // Not stale: as it was. No skill was written.
    expect(read(home, '.gemini', 'settings.json')).toBe(gemini);
    expect(read(kiro)).toBe(mine);
    expect(existsSync(join(home, '.agents', 'skills', 'ansible-flow'))).toBe(false);
  });

  it('a hand-written Codex table and an entry that starts something else are never reported', async () => {
    mkdirSync(join(home, '.codex'));
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      `[mcp_servers.ansible-flow]\ncommand = "node"\nargs = [${JSON.stringify(storage(OLD))}]\n`,
    );
    mkdirSync(join(home, '.gemini'));
    writeFileSync(
      join(home, '.gemini', 'settings.json'),
      '{"mcpServers": {"ansible-flow": {"command": "npx", "args": ["-y", "ansible-flow-mcp"]}}}',
    );
    expect(await staleRegistrations(AGENTS, files(), storage(NEW))).toEqual([]);
    expect(await registration('codex', files())).toMatchObject({ hand: true });
    expect(await registration('gemini', files())).toMatchObject({ command: 'npx' });
    expect((await registration('gemini', files()))?.server).toBeUndefined();

    // The diagnostics say so per agent.
    const lines = registrationLines(await agentRegistrations(files()), storage(NEW));
    expect(lines.find((l) => l.startsWith('- Codex'))).toContain('written by hand');
    expect(lines.find((l) => l.startsWith('- Gemini CLI'))).toContain('not an mcp.js');
    expect(lines.find((l) => l.startsWith('- Claude Code'))).toBe('- Claude Code: not registered');
  });

  it('the diagnostics show a missing server and another ID’s copy', async () => {
    mkdirSync(join(storage('other.x'), '..'), { recursive: true });
    writeFileSync(storage('other.x'), '');
    await write(['zcode'], launch(storage(OLD)));
    await write(['copilot'], launch(storage('other.x')));
    const lines = registrationLines(await agentRegistrations(files()), storage(NEW));
    expect(lines.find((l) => l.startsWith('- ZCode'))).toMatch(
      /starts `.+mcp\.js`: \*\*missing\*\*$/,
    );
    expect(lines.find((l) => l.startsWith('- GitHub Copilot CLI'))).toContain(
      'there, but another extension ID',
    );
    // An editor's MCP file in the AFD-172 report too.
    const [kiro] = await hostConfigs({ home, platform: 'win32' }, ['kiro']);
    expect(kiro && configLines(kiro).join('\n')).not.toContain('missing');
    await write(['kiro'], launch(storage(OLD)));
    const [after] = await hostConfigs({ home, platform: 'win32' }, ['kiro']);
    expect(after && configLines(after, storage(NEW)).join('\n')).toContain('**missing**');
  });
});
