// AFD-564: Stop reaches a run from the moment it is asked for.
import { describe, expect, it } from 'vitest';
import { GoingRuns } from '../../../src/node/run/goingRuns';

describe('the runs a stop reaches', () => {
  it('a run being prepared is stopped, and Stop says so', async () => {
    const seen: boolean[] = [];
    const going = new GoingRuns((any) => seen.push(any));
    const run = going.prepare('edge');
    expect(await going.stop('edge')).toBe('stopped');
    expect(run.signal.aborted).toBe(true);
    run.done();
    expect(await going.stop('edge')).toBe('none');
    expect(seen).toEqual([true, false]);
  });

  it('a second run asked for does not take the first one out of reach', async () => {
    const going = new GoingRuns();
    let stopped = 0;
    const stop = async () => {
      stopped++;
    };
    const first = going.add('edge', stop);
    const second = going.prepare('edge');
    second.done();
    expect(await going.stop()).toBe('stopped');
    expect(stopped).toBe(1);
    const other = going.add('core', stop);
    expect(await going.stop()).toBe('which');
    first();
    other();
    expect(await going.stop()).toBe('none');
  });
});
