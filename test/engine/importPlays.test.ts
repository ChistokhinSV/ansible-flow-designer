// Imported playbooks whose hosts part ways (R3T5-1, R3T5-2): a change window with a rescue, plays on
// hosts of their own. ansible-playbook and the imported flow run side by side in each image and must
// do the same work on the same hosts. Opt-in (Docker): `just test-engine`.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { summarizeRun } from '../../src/core/run/events';
import { hostOutcomes, outcomeText } from '../../src/core/run/outcome';
import { PLAYBOOK_CASES } from '../shared/playbookCases';
import { ranPlaybook, type StagedCase, stagePlaybooks } from '../shared/playbookRuns';

const IMAGES = (
  process.env.AFD_ENGINE_IMAGES ?? 'ps-probe-env:2.19,ps-probe-env:2.20,ps-probe-env:2.21'
).split(',');
const CALLBACKS = resolve(__dirname, '../../probe/callback_plugins');

describe.each(IMAGES)('playbooks and their flows on %s', (image) => {
  let dir = '';
  let staged: StagedCase[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'afd-plays-'));
    chmodSync(dir, 0o777);
    staged = await stagePlaybooks(dir, PLAYBOOK_CASES);
    execFileSync(
      'docker',
      [
        ...['run', '--rm', '-v', `${dir}:/work`, '-v', `${CALLBACKS}:/afd/callbacks:ro`],
        ...['-e', 'ANSIBLE_CALLBACK_PLUGINS=/afd/callbacks'],
        ...['-e', 'ANSIBLE_HOST_PATTERN_MISMATCH=ignore', '-e', 'ANSIBLE_LOCALHOST_WARNING=False'],
        ...[image, 'sh', '/work/run-all.sh'],
      ],
      { stdio: 'pipe', timeout: 1_200_000 },
    );
  }, 1_260_000);

  afterAll(() => {
    if (dir && !process.env.AFD_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  PLAYBOOK_CASES.forEach((c, i) => {
    it(c.name, () => {
      const book = ranPlaybook(dir, i, 'book');
      const flow = ranPlaybook(dir, i, 'flow');
      expect(book.logs, book.text).toEqual(c.logs);
      expect(flow.logs, flow.text).toEqual(c.flow ?? c.logs);
      const { doc, build } = staged[i] as StagedCase;
      const summary = summarizeRun(flow.events, build.routes);
      expect(Object.values(summary.passedOver ?? {})).toEqual(c.over ? [c.over] : []);
      expect(summary.hosts.sort()).toEqual(Object.keys(c.logs).sort());
      if (!c.said) return;
      const hosts = hostOutcomes(doc, summary);
      expect(Object.fromEntries(hosts.map((h) => [h.name, outcomeText(h)]))).toEqual(c.said);
    });
  });
});
