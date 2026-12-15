// AFD-446: a step-by-step run on Ansible Flow Server, driven as a local one is (StepDriver): the
// debug adapter and the canvas's step controls do not know where the run goes. The server keeps
// the control; this side sends commands and asks about the pause over its step and inspect
// routes, and reads the pause from the run's view as the event stream brings it.

import {
  type FailureFilters,
  type InspectAnswer,
  type InspectArgs,
  type InspectOp,
  type PointSpec,
  type RunStep,
  STEP_VERSION,
  type StepCommand,
  type StepControl,
  type StepPause,
} from '../../core/run/step';
import type { StepDriver } from '../run/runFlow';
import { type RunnerClient, RunnerError } from './client';

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The driver of run `id`. `step` is the run's step state as last seen (the view's `step`): the
 * pause and the points are read from it, never asked for.
 */
export function remoteStepDriver(
  client: Pick<RunnerClient, 'step' | 'inspect'>,
  id: string,
  step: () => RunStep | undefined,
): StepDriver {
  const send = async (body: Parameters<RunnerClient['step']>[1]): Promise<string | undefined> => {
    try {
      await client.step(id, body);
      return undefined;
    } catch (e) {
      return words(e);
    }
  };
  return {
    send: (command: StepCommand) => send({ command }),
    setPoints: (points: PointSpec[]) => send({ points }),
    setFailures: (failures: FailureFilters) => send({ failures }),
    paused: (): StepPause | undefined => step()?.paused,
    // The server holds the control: this is only what a caller may read of it.
    control: (): StepControl => ({
      v: STEP_VERSION,
      command: 'continue',
      points: step()?.settings ?? step()?.points ?? [],
    }),
    async inspect(op: InspectOp, args: InspectArgs = {}): Promise<InspectAnswer> {
      try {
        return await client.inspect(id, op, args);
      } catch (e) {
        // 410: that pause or the run has ended; 409: the run does not wait now.
        const status = e instanceof RunnerError ? e.status : undefined;
        if (status === 410 || status === 409) return { gone: true };
        return { error: words(e) };
      }
    },
  };
}
