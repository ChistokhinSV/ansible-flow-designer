// AFD-458: what a script takes, read from its text.
import { describe, expect, it } from 'vitest';
import {
  fieldArgument,
  fieldInput,
  scriptFields,
  scriptRuns,
  withFieldArgument,
} from '../../../src/core/flow/scriptFields';

const BGP = `#!/usr/bin/env python3
"""Checks BGP neighbours."""
import argparse, json, os

parser = argparse.ArgumentParser(description="BGP check")
parser.add_argument("device", help="The device to ask")
parser.add_argument(
    "--site",
    required=True,
    help="Site the report is for "
         "(as in the inventory)",
)
parser.add_argument("-t", "--timeout", type=int, default=30, help="Seconds to wait (default %(default)s)")
parser.add_argument("--state", choices=["up", "down", "any"], default="any")
parser.add_argument("--neighbour", action="append", dest="neighbours")  # may repeat
parser.add_argument("--no-color", action="store_true")
parser.add_argument("--keep", action="store_false", help="Keep the files")
parser.add_argument("--version", action="version", version="1.0")
parser.add_argument(name_from_a_variable, help="Not readable")
args = parser.parse_args()
raw = os.environ["AFD_INPUT"]
data = json.loads(raw)
print(json.dumps({"vrf": data["vrf"], "note": data.get("note"), "site": data.get("site", "x")}))
`;

describe('script fields', () => {
  const fields = scriptFields(BGP, 'scripts/check_bgp.py');
  const by = (name: string) => fields.find((f) => f.name === name);

  it('reads argparse arguments in order, then the input keys that are not among them', () => {
    expect(fields.map((f) => `${f.from}:${f.name}`)).toEqual([
      'argument:device',
      'argument:site',
      'argument:timeout',
      'argument:state',
      'argument:neighbours',
      'argument:no_color',
      'argument:keep',
      'input:vrf',
      'input:note',
    ]);
  });

  it('takes type, default, help, choices and whether it is needed from the call', () => {
    expect(by('device')).toEqual({
      name: 'device',
      type: 'string',
      from: 'argument',
      required: true,
      description: 'The device to ask',
    });
    expect(by('site')).toMatchObject({
      flag: '--site',
      required: true,
      description: 'Site the report is for (as in the inventory)',
    });
    expect(by('timeout')).toMatchObject({
      type: 'integer',
      flag: '--timeout',
      default: 30,
      description: 'Seconds to wait (default )',
    });
    expect(by('timeout')?.required).toBeUndefined();
    expect(by('state')).toMatchObject({ choices: ['up', 'down', 'any'], default: 'any' });
    expect(by('neighbours')).toMatchObject({
      type: 'list',
      many: true,
      repeat: true,
      flag: '--neighbour',
    });
    expect(by('no_color')).toMatchObject({ type: 'boolean', switch: true, flag: '--no-color' });
    expect(by('keep')).toMatchObject({ switch: true, whenFalse: true });
    // A key read with [] is needed; one read with .get is not.
    expect(by('vrf')?.required).toBe(true);
    expect(by('note')?.required).toBeUndefined();
  });

  it('writes each argument for the command line, reading the input of its name', () => {
    const arg = (name: string) => fieldArgument(by(name) as never);
    expect(arg('device')).toBe('{{ device | string | quote }}');
    expect(arg('site')).toBe('--site={{ site | string | quote }}');
    expect(arg('timeout')).toBe('--timeout={{ timeout | string | quote }}');
    // Found by a run: with one flag before all the values argparse refused the second value.
    expect(arg('neighbours')).toBe(
      '{% for one in neighbours | default([], true) %}--neighbour={{ one | string | quote }} {% endfor %}',
    );
    expect(
      fieldArgument({ name: 'ports', type: 'list', from: 'argument', flag: '--ports', many: true }),
    ).toBe(
      "{% if ports is defined and ports is not none %}--ports {{ ports | map('string') | map('quote') | join(' ') }}{% endif %}",
    );
    expect(arg('no_color')).toBe("{{ '--no-color' if no_color | default(false) | bool else '' }}");
    expect(arg('keep')).toBe("{{ '--keep' if not (keep | default(true) | bool) else '' }}");
    expect(arg('vrf')).toBeUndefined();
  });

  it('adds an argument to the line once', () => {
    const site = by('site') as never;
    const one = withFieldArgument('{{ inventory_hostname }}', site);
    expect(one).toBe('{{ inventory_hostname }} --site={{ site | string | quote }}');
    expect(withFieldArgument(one, site)).toBe(one);
    expect(withFieldArgument(undefined, by('vrf') as never)).toBeUndefined();
    expect(withFieldArgument('x', by('vrf') as never)).toBe('x');
  });

  // AFD-503 (R1T6-15). The same line is run against argparse in test/engine/engine.test.ts.
  it('writes ordinary argparse options so that the script takes them', () => {
    const found = scriptFields(
      `import argparse
p = argparse.ArgumentParser()
p.add_argument("target")
p.add_argument("files", nargs="*")
p.add_argument("--color", action=argparse.BooleanOptionalAction, default=True)
p.add_argument("--fast", action=BooleanOptionalAction)
p.add_argument("--strict", type=bool, default=True)
p.add_argument("--text", default="d")
p.add_argument("command", nargs=argparse.REMAINDER)
`,
      'a.py',
    );
    expect(found.map((f) => f.name)).toEqual([
      'target',
      'files',
      'color',
      'fast',
      'strict',
      'text',
    ]);
    expect(found[2]).toEqual({
      name: 'color',
      type: 'boolean',
      from: 'argument',
      flag: '--color',
      noFlag: '--no-color',
      default: true,
    });
    const line = found.reduce<string | undefined>(withFieldArgument, undefined);
    // Options first; positional arguments after --, where a leading dash is no option.
    expect(line).toBe(
      [
        "{{ '--color' if color | bool else '--no-color' }}",
        "{% if fast is defined and fast is not none %}{{ '--fast' if fast | bool else '--no-fast' }}{% endif %}",
        "--strict={{ 'true' if strict | bool else '' }}",
        '--text={{ text | string | quote }}',
        '--',
        '{{ target | string | quote }}',
        "{% if files is defined and files is not none %}{{ files | map('string') | map('quote') | join(' ') }}{% endif %}",
      ].join(' '),
    );
    // Adding any of them again changes nothing, also where the flag was written by hand.
    for (const f of found) expect(withFieldArgument(line, f)).toBe(line);
    expect(withFieldArgument('--text lab', found[5] as never)).toBe('--text lab');
  });

  it('makes the step input: what the script gets by without may be undefined', () => {
    expect(fieldInput(by('site') as never)).toEqual({
      type: 'string',
      required: true,
      description: 'Site the report is for (as in the inventory)',
    });
    expect(fieldInput(by('timeout') as never)).toMatchObject({ type: 'integer', default: 30 });
    expect(fieldInput(by('note') as never)).toEqual({ type: 'any', optional: true });
    expect(fieldInput(by('no_color') as never)).toEqual({ type: 'boolean' });
  });

  it('finds nothing in a script that declares nothing, and reads jq keys of a shell script', () => {
    expect(scriptFields('print("hello")\n', 'scripts/hello.py')).toEqual([]);
    expect(
      scriptFields(
        '#!/bin/sh\n# echo "$AFD_INPUT" | jq -r .old\nsite=$(echo "$AFD_INPUT" | jq -r \'.site\')\necho "$site"\n',
        'scripts/count.sh',
      ),
    ).toEqual([{ name: 'site', type: 'any', from: 'input' }]);
    // A call that never closes, as while it is being typed.
    expect(scriptFields('p.add_argument("--site", help="x"\n', 'a.py')).toEqual([]);
  });

  it('says where a script runs and how often', () => {
    expect(scriptRuns({})).toBe('targets');
    expect(scriptRuns({ keywords: { run_once: true } })).toBe('first');
    expect(scriptRuns({ params: { run_on: 'controller' } })).toBe('controller');
    expect(scriptRuns({ params: { run_on: 'controller' }, keywords: { run_once: 'yes' } })).toBe(
      'once',
    );
    expect(scriptRuns({ params: { run_on: 'controller' }, keywords: { run_once: false } })).toBe(
      'controller',
    );
  });
});
