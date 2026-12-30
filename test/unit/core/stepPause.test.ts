// The command a canvas or a key sends goes to the pause that was on the screen, not to a later one
// that another panel, the debug toolbar or an agent brought the run to meanwhile.
import { describe, expect, it, vi } from 'vitest';
import type { RunView } from '../../../src/core/protocol';
import { pauseRefusal, type StepPause } from '../../../src/core/run/step';
import type { StepDriver } from '../../../src/node/run/runFlow';

vi.mock('vscode', () => ({
  EventEmitter: class {
    event = () => undefined;
    fire() {}
  },
  commands: { executeCommand: async () => undefined },
}));

const at = (id: string, over: Partial<StepPause> = {}): StepPause => ({
  id,
  node: 'N1',
  play: '[push] Push baseline',
  hosts: ['sw-edge-01'],
  since: 0,
  timeout: 60,
  ...over,
});

describe('AFD-559: the pause a command was given for', () => {
  it('Step, Continue and Retry go only there; Stop and Pause always; none named: the current one', () => {
    for (const command of ['step', 'continue', 'retry'] as const) {
      expect(pauseRefusal(command, 'k-1', at('k-1'))).toBeUndefined();
      expect(pauseRefusal(command, undefined, at('k-2'))).toBeUndefined();
      expect(pauseRefusal(command, 'k-1', at('k-2'))).toMatch(
        /^Nothing was sent: .* now, before Push baseline\./,
      );
      expect(pauseRefusal(command, '', at('k-2', { kind: 'failure' }))).toMatch(/after Push/);
      expect(pauseRefusal(command, 'k-1', undefined)).toMatch(/went on from that pause/);
    }
    expect(pauseRefusal('stop', 'k-1', at('k-2'))).toBeUndefined();
    expect(pauseRefusal('pause', 'k-1', undefined)).toBeUndefined();
  });

  it("VS Code's keys and canvas name the pause last shown", async () => {
    const { sendStep, stepReported, stepStarted } = await import(
      '../../../src/extension/run/stepRun'
    );
    const sent: unknown[] = [];
    const driver = {
      send: async (command: string, pause?: string) => {
        sent.push([command, pause]);
        return undefined;
      },
    } as unknown as StepDriver;
    const flow = { toString: () => 'file:///push.flow.yaml' } as never;
    const run = stepStarted(flow, driver);
    const shown = (paused?: StepPause) =>
      stepReported(flow, {
        id: 'r',
        mode: 'check',
        state: 'running',
        startedAt: '',
        step: { every: true, points: [], pauses: 1, ...(paused ? { paused } : {}) },
      } as RunView);
    shown(at('k-1'));
    await sendStep('step');
    // A second canvas, or a press before the next view: its own pause.
    await sendStep('step', flow, 'k-0');
    // A menu passes something else as its second argument.
    await sendStep('continue', flow, { group: 1 });
    shown(at('k-2'));
    await sendStep('continue', flow);
    shown();
    await sendStep('continue', flow);
    run.dispose();
    expect(sent).toEqual([
      ['step', 'k-1'],
      ['step', 'k-0'],
      ['continue', 'k-1'],
      ['continue', 'k-2'],
      ['continue', ''],
    ]);
    expect(await sendStep('step', flow)).toBe('none');
  });
});
