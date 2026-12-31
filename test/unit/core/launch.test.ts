// AFD-82: the launch dialog's fields and what they read as, and the real-run confirmation, which
// says the same words in the dialog as in the Command Palette's modal.
import { describe, expect, it } from 'vitest';
import type { FlowDocument } from '../../../src/core/flow/types';
import {
  agreedFacts,
  checkInputs,
  hostNames,
  inventoryLine,
  type LaunchFacts,
  launchFields,
  losesSpaces,
  parsedPreview,
  parseInput,
  readFields,
  realRunLines,
  realRunQuestion,
  sameFacts,
} from '../../../src/core/run/launch';

const doc = {
  schema_version: 2,
  flow: {
    id: '01M5C563009PSD1BVFF8ZZKCAD',
    key: 'ntp-rollout',
    name: 'NTP rollout',
    version: 2,
    status: 'draft',
    inputs: {
      timezone: { type: 'string', required: true },
      devices: { type: 'host_list', targets: true },
      ntp_servers: { type: 'list', required: true },
      change_ticket: { type: 'string', default: 'CHG-0000' },
      enable_secret: { type: 'string', required: true },
      retries: { type: 'integer' },
    },
  },
  nodes: [],
  edges: [],
} as unknown as FlowDocument;

const facts: LaunchFacts = {
  sources: ['inventory/lab.ini'],
  count: 10,
  hosts: [
    'lab-sw-01',
    'lab-sw-02',
    'lab-sw-03',
    'lab-sw-04',
    'lab-sw-05',
    'lab-sw-06',
    'lab-sw-07',
    'lab-sw-08',
    'lab-sw-09',
    'lab-sw-10',
  ],
  unknown: ['lab-sw-99'],
  uses: [{ pattern: 'jump', declared: '{{ jump }}', nodes: ['copy-image'], count: 1, prod: [] }],
  prod: ['prod_core'],
  vault: false,
  environment: 'docker: afd-ee:2.19',
};

describe('launchFields', () => {
  it('required inputs and host lists first, remembered or suggested text, secrets empty', () => {
    const fields = launchFields(
      doc,
      { timezone: 'UTC', enable_secret: 'x', ntp_servers: ['10.20.0.10'] },
      true,
    );
    expect(fields.map((f) => f.name)).toEqual([
      'timezone',
      'devices',
      'ntp_servers',
      'enable_secret',
      'change_ticket',
      'retries',
    ]);
    const by = Object.fromEntries(fields.map((f) => [f.name, f]));
    expect(by.timezone?.text).toBe('UTC');
    // A skeleton run suggests localhost for the targets nobody gave yet (AFD-71).
    expect(by.devices).toMatchObject({ text: 'localhost', targets: true, required: true });
    expect(by.ntp_servers?.text).toBe('10.20.0.10');
    // A remembered secret is never shown (and never remembered in the first place).
    expect(by.enable_secret).toMatchObject({ secret: true, text: '' });
    expect(by.change_ticket?.text).toBe('CHG-0000');
  });

  it('with inventory groups to pick, a skeleton run starts with no hosts (AFD-95, X5)', () => {
    const fields = launchFields(doc, {}, true, false);
    expect(fields.find((f) => f.name === 'devices')?.text).toBe('');
    // What was remembered still wins.
    const again = launchFields(doc, { devices: ['lab'] }, true, false);
    expect(again.find((f) => f.name === 'devices')?.text).toBe('lab');
  });
});

describe('parseInput', () => {
  it('a list takes items separated by commas or a JSON list (round 1: W10)', () => {
    expect(parseInput('list', '10.20.0.10, 10.20.0.11')).toEqual({
      value: ['10.20.0.10', '10.20.0.11'],
    });
    expect(parseInput('list', '["a", 2]')).toEqual({ value: ['a', 2] });
    expect(parseInput('list', '[broken')).toHaveProperty('error');
    expect(parsedPreview('list', '10.20.0.10, 10.20.0.11')).toBe(
      '2 items: "10.20.0.10", "10.20.0.11"',
    );
  });

  it('host lists, dicts, numbers and booleans read as their type or say what they expect', () => {
    expect(parseInput('host_list', 'lab, lab-sw-01\ncore,')).toEqual({
      value: ['lab', 'lab-sw-01', 'core'],
    });
    expect(parseInput('dict', 'vlan: 10\nname: users')).toEqual({
      value: { vlan: 10, name: 'users' },
    });
    expect(parseInput('dict', '{"a": 1}')).toEqual({ value: { a: 1 } });
    // AFS-566: YAML's own short form of a map.
    expect(parseInput('dict', '{h1: a, n: 2}')).toEqual({ value: { h1: 'a', n: 2 } });
    for (const no of ['{h1: a', '{{ given }}', '{% if x %}', '[a]'])
      expect(parseInput('dict', no)).toHaveProperty('error');
    expect(parseInput('dict', '- not a dict')).toHaveProperty('error');
    expect(parseInput('integer', '12')).toEqual({ value: 12 });
    expect(parseInput('integer', '1.5')).toEqual({ error: 'a whole number' });
    expect(parseInput('boolean', 'no')).toEqual({ value: false });
    expect(parseInput('boolean', 'maybe')).toEqual({ error: 'true or false' });
  });

  it('a host list typed as a JSON list is its names; a broken one is refused (AFD-355)', () => {
    expect(parseInput('host_list', ' ["sw-edge-01", "sw-edge-02", 7] ')).toEqual({
      value: ['sw-edge-01', 'sw-edge-02', '7'],
    });
    for (const text of ['["sw-edge-01",', '[["a"]]', '["a, b"]', '[""]', '[{}]'])
      expect(parseInput('host_list', text)).toEqual({
        error: 'a JSON list of names, or names separated by commas',
      });
  });

  it('a device whose name has a blank is one name, never two (AFD-564)', () => {
    expect(parseInput('host_list', '["core 01"]')).toEqual({ value: ['core 01'] });
    // Typed as text it may be one device or two names: refused, with how to say it.
    expect(parseInput('host_list', 'db, core 01')).toEqual({
      error: 'names separated by commas (one name with a blank in it: ["core 01"])',
    });
    // What was remembered or picked comes back as it was.
    const fields = launchFields(doc, { devices: ['core 01'] }, false);
    const devices = fields.filter((f) => f.name === 'devices');
    expect(devices[0]?.text).toBe('["core 01"]');
    expect(readFields(devices, {})).toEqual({ inputs: { devices: ['core 01'] } });
    expect(hostNames('["core 01"]')).toEqual(['core 01']);
    expect(hostNames('db, core 01')).toEqual(['db', 'core 01']);
  });
});

describe('readFields', () => {
  const fields = launchFields(doc, {}, false);

  it('names the first field that is missing or does not read', () => {
    expect(readFields(fields, { timezone: 'UTC' })).toEqual({
      error: 'devices is required',
      field: 'devices',
    });
    expect(
      readFields(fields, {
        timezone: 'UTC',
        devices: 'lab',
        ntp_servers: 'a, b',
        enable_secret: 's',
        retries: 'many',
      }),
    ).toEqual({ error: 'retries: expected a whole number', field: 'retries' });
  });

  it('a value nobody edited runs as it is (AFD-498)', () => {
    const inputs = {
      vlans: {
        type: 'list',
        default: [
          { id: 10, name: 'users' },
          { id: 20, name: 'voice' },
        ],
      },
      words: { type: 'list', default: ['a, b', 'c'] },
      flags: { type: 'list', default: [false] },
      names: { type: 'list', default: ['a', 'b'] },
      nothing: { type: 'any', default: null },
      ratio: { type: 'any', default: 1.5 },
    };
    const odd = launchFields({ flow: { inputs } } as unknown as FlowDocument, {}, false);
    const values = Object.fromEntries(Object.entries(inputs).map(([n, f]) => [n, f.default]));
    expect(readFields(odd, {})).toEqual({ inputs: values });
    // Edited: a list is JSON where commas would cut it, a number stays one.
    const text = Object.fromEntries(odd.map((f) => [f.name, f.text]));
    expect(text).toMatchObject({ words: '["a, b","c"]', names: 'a, b' });
    const edited = {
      vlans: `${text.vlans?.replace('voice', 'phones')}`,
      ratio: '2.5',
      nothing: 'x',
    };
    expect(readFields(odd, edited)).toEqual({
      inputs: {
        ...values,
        vlans: [
          { id: 10, name: 'users' },
          { id: 20, name: 'phones' },
        ],
        ratio: 2.5,
        nothing: 'x',
      },
    });
  });

  it('a text nobody edited runs byte for byte (AFD-512)', () => {
    const inputs = {
      cert: { type: 'string', default: '-----BEGIN-----\nabc\n-----END-----\n' },
      lead: { type: 'string', default: '  lead' },
      any: { type: 'any', default: ' x ' },
      sites: { type: 'list', default: "{{ groups['web'] }}" },
      count: { type: 'integer', default: '3' },
    };
    const fields = launchFields({ flow: { inputs } } as unknown as FlowDocument, {}, false);
    const values = Object.fromEntries(Object.entries(inputs).map(([n, f]) => [n, f.default]));
    const asShown = Object.fromEntries(fields.map((f) => [f.name, f.text]));
    for (const texts of [{}, asShown])
      expect(readFields(fields, texts)).toEqual({ inputs: { ...values, count: 3 } });
    // Taking the spaces out, or a line of the text, is an edit.
    const edited = { lead: 'lead', cert: 'abc\n', any: ' y', sites: 'a, b' };
    expect(readFields(fields, edited)).toEqual({
      inputs: { ...edited, count: 3, sites: ['a', 'b'] },
    });
    // Typed on one line, spaces round a text are not meant; several lines are kept whole.
    expect(parseInput('string', ' a ')).toEqual({ value: 'a' });
    // The field says so (AFD-564), only where it is so.
    const typed = { type: 'string', text: '' };
    expect(losesSpaces(typed, ' a ')).toBe(true);
    expect([' ', 'a b', ' a\nb '].map((t) => losesSpaces(typed, t))).toEqual([false, false, false]);
    expect(losesSpaces({ type: 'string', text: ' lead' }, ' b ')).toBe(false);
    expect(parseInput('string', 'a\nb\n')).toEqual({ value: 'a\nb\n' });
  });

  it('an empty default, and a value someone emptied, are given empty (AFD-560)', () => {
    const inputs = {
      note: { type: 'string', default: '' },
      extra: { type: 'list', default: [] },
      backup: { type: 'string', default: '192.0.2.7' },
      servers: { type: 'list', default: ['192.0.2.7'] },
      map: { type: 'dict', default: { a: 1 } },
      retries: { type: 'integer', default: 3 },
      comment: { type: 'string' },
    };
    const own = launchFields({ flow: { inputs } } as unknown as FlowDocument, {}, false);
    const emptied = { backup: '', servers: ' ', map: '', retries: '', comment: '' };
    expect(readFields(own, emptied)).toEqual({
      // Never given: what started empty and stayed so, and an emptied number.
      inputs: { note: '', extra: [], backup: '', servers: [], map: {} },
    });
  });

  it('checkInputs counts the hosts while other fields are empty; only a host list holds it (AFD-91)', () => {
    // Round 2 (S5): devices set, ntp_servers still empty.
    expect(checkInputs(fields, { timezone: 'UTC', devices: 'lab' })).toEqual({
      inputs: { timezone: 'UTC', devices: ['lab'], change_ticket: 'CHG-0000' },
    });
    expect(checkInputs(fields, { timezone: 'UTC', ntp_servers: 'a' })).toEqual({
      error: 'devices is required',
      field: 'devices',
    });
  });

  it('every field read: optional empty ones left out', () => {
    expect(
      readFields(fields, {
        timezone: 'UTC',
        devices: 'lab',
        ntp_servers: 'a, b',
        enable_secret: 's',
      }),
    ).toEqual({
      inputs: {
        timezone: 'UTC',
        devices: ['lab'],
        ntp_servers: ['a', 'b'],
        enable_secret: 's',
        change_ticket: 'CHG-0000',
      },
    });
  });
});

describe('the real-run confirmation', () => {
  it('says what 0.52.0 said in its modal, line for line', () => {
    expect(realRunQuestion('NTP rollout', facts)).toBe(
      'Run "NTP rollout" for real on 10 hosts and 1 inventory_target host?',
    );
    expect(realRunLines(facts)).toEqual([
      'This is not check mode: bound nodes change the devices.',
      'Inventory: inventory/lab.ini',
      'Hosts: 10 (lab-sw-01, lab-sw-02, lab-sw-03, lab-sw-04, lab-sw-05, lab-sw-06, lab-sw-07, lab-sw-08, …)',
      'Not in the inventory: lab-sw-99',
      'Also on inventory_target jump: 1 host ([copy-image])',
      'Production-looking: prod_core',
      'Environment: docker: afd-ee:2.19',
    ]);
    expect(realRunLines({ ...facts, unknown: [], uses: [], prod: [] })).toContain(
      'No production-looking groups or hosts',
    );
  });

  it('other facts at Run: another host, another count or another environment', () => {
    expect(sameFacts(facts, { ...facts, hosts: [...facts.hosts].reverse() })).toBe(true);
    expect(sameFacts(facts, { ...facts, count: 11 })).toBe(false);
    expect(sameFacts(facts, { ...facts, prod: [] })).toBe(false);
    expect(sameFacts(facts, { ...facts, environment: 'local' })).toBe(false);
    expect(sameFacts(facts, { ...facts, sources: ['inventory/other.yml'] })).toBe(false);
    expect(sameFacts({ ...facts, state: { host: 'a' } }, { ...facts, state: { host: 'b' } })).toBe(
      false,
    );
  });

  it('AFD-584: what changed while a question stood is asked again, or not run', async () => {
    const other = { ...facts, hosts: ['sw-edge-01', 'sw-edge-02'], count: 2 };
    const reads =
      (...list: (typeof facts)[]) =>
      async () =>
        ({ ok: true, facts: list.length > 1 ? list.shift() : list[0] }) as {
          ok: true;
          facts: typeof facts;
        };
    const asked: number[] = [];
    const ask = async (f: typeof facts) => asked.push(f.count) > 0;
    expect(await agreedFacts(facts, reads(facts), ask)).toEqual({ facts });
    expect(asked).toEqual([]);
    expect(await agreedFacts(facts, reads(other), ask)).toEqual({ facts: other });
    expect(asked).toEqual([2]);
    // Changed back while asked about the other: asked about that too.
    expect(await agreedFacts(facts, reads(other, facts), ask)).toEqual({ facts });
    expect(asked).toEqual([2, 2, facts.count]);
    expect(await agreedFacts(facts, reads(other), async () => false)).toBe('cancelled');
    expect(await agreedFacts(facts, reads(other))).toBe('changed');

    // The same names elsewhere are asked about; a key file that is new at each read is not.
    const at = (host: string, key: string) => ({ ...facts, state: { host, key } });
    asked.length = 0;
    expect(await agreedFacts(at('a', '1'), reads(at('a', '2'), at('a', '3')), ask)).toEqual({
      facts: at('a', '3'),
    });
    expect(asked).toEqual([]);
    expect(await agreedFacts(at('a', '1'), reads(at('a', '2')))).toBe('changed');
    expect(await agreedFacts(at('a', '1'), reads(at('b', '2'), at('b', '3')))).toBe('changed');
  });
});

describe("the dialog's Inventory line (AFD-385)", () => {
  const cfg = ['[defaults]', 'inventory = inventory.ini', 'host_key_checking = False'].join('\n');
  it('names the inventory ansible.cfg names before the dialog knows any hosts', () => {
    expect(inventoryLine('', undefined, cfg)).toBe('inventory.ini (from ansible.cfg)');
  });
  it('the setting and the sources the inventory answered with come first', () => {
    expect(inventoryLine('hosts.yml', ['other.ini'], cfg)).toBe('hosts.yml');
    expect(inventoryLine('', ['/repo/other.ini'], cfg)).toBe('/repo/other.ini');
  });
  it('AFD-406: sources that are the ones ansible.cfg names are said as it names them', () => {
    expect(inventoryLine('', ['/home/dana/work/inventory.ini'], cfg)).toBe(
      'inventory.ini (from ansible.cfg)',
    );
    const nested = ['[defaults]', 'inventory = ./inv/hosts.ini'].join('\n');
    expect(inventoryLine('', ['C:\\work\\inv\\hosts.ini'], nested)).toBe(
      './inv/hosts.ini (from ansible.cfg)',
    );
  });
  it("says Ansible's default without an ansible.cfg that names one", () => {
    expect(inventoryLine('', [], undefined)).toMatch(/^Ansible's default/);
    expect(inventoryLine('', [], ['[defaults]', 'forks = 5'].join('\n'))).toMatch(
      /^Ansible's default/,
    );
  });
});
