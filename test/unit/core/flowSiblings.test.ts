// AFD-558: two flows of one folder with one key wrote over each other's generated/<key>.yml, and
// nothing said so.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { sameKeyBeside, sameKeyFindings } from '../../../src/node/flowSiblings';
import { readExample } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'afd-siblings-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const flow = (key: string) =>
  readExample('edge-baseline.flow.yaml').replace(/^( +key: ).*$/m, `$1${key}`);

it('finds the other flows of the folder with the same key, and only those', () => {
  const core = join(dir, 'Upgrade_core.flow.yaml');
  const edge = join(dir, 'Upgrade_edge.flow.yaml');
  writeFileSync(core, flow('upgrade'));
  writeFileSync(edge, flow('upgrade'));
  writeFileSync(join(dir, 'other.flow.yaml'), flow('upgrade-other'));
  writeFileSync(join(dir, 'broken.flow.yaml'), 'flow: [');
  writeFileSync(join(dir, 'notes.yaml'), flow('upgrade'));
  mkdirSync(join(dir, 'core'));
  writeFileSync(join(dir, 'core/upgrade.flow.yaml'), flow('upgrade'));
  expect(sameKeyBeside(core, 'upgrade')).toEqual(['Upgrade_edge.flow.yaml']);
  expect(sameKeyFindings(edge, 'upgrade')).toEqual([
    expect.objectContaining({
      code: 'generated-clash',
      message: expect.stringMatching(
        /^Upgrade_core\.flow\.yaml has the key "upgrade" too.*generated\/upgrade\.yml/,
      ),
      path: ['flow', 'key'],
    }),
  ]);
  expect(sameKeyFindings(core, undefined)).toEqual([]);
  // A new key ends it, also for the flow that was read before; a flow as JSON is read too.
  writeFileSync(edge, '{"schema_version": 2, "flow": {"name": "x", "key": "edge"}, "nodes": []}');
  utimesSync(edge, new Date(), new Date(Date.now() + 5000));
  expect(sameKeyFindings(core, 'upgrade')).toEqual([]);
  expect(sameKeyBeside(core, 'edge')).toEqual(['Upgrade_edge.flow.yaml']);
});
