// AFD-473: an approval's evidence in one line (the canvas beside Approve and Reject).
import { describe, expect, it } from 'vitest';
import type { ApprovalEvidence } from '../../../src/core/protocol';
import { evidenceText } from '../../../src/core/run/evidence';
import { HOST_OUTCOME_KINDS } from '../../../src/core/run/outcome';

const checked = (compared: NonNullable<ApprovalEvidence['checkRun']>['compared']) =>
  ({ state: 'recorded', version: 'v1', checkRun: { number: 4, compared } }) as ApprovalEvidence;

describe('evidenceText', () => {
  it('names what differs and what was not verified, by fact, in a set order', () => {
    expect(
      evidenceText(
        checked({
          inventory: { is: 'differs' },
          commit: { is: 'differs' },
          selection: { is: 'not verified' },
          devices: { is: 'same' },
        }),
      ),
    ).toBe('Compared with check 4: commit and inventory differ; hosts asked for not verified.');
    expect(evidenceText(checked({ devices: { is: 'differs' } }))).toBe(
      'Compared with check 4: devices differs.',
    );
    expect(evidenceText(checked({ commit: { is: 'same' } }))).toBe(
      'Compared with check 4: the same.',
    );
  });

  it('says when there is nothing to compare, and when it was read now', () => {
    expect(evidenceText({ state: 'none' })).toBe('No earlier check to compare with.');
    expect(evidenceText({ state: 'unverifiable', why: 'the check ran on another commit' })).toBe(
      'The earlier check could not be read: the check ran on another commit.',
    );
    expect(evidenceText({ state: 'legacy' })).toBe('The evidence was not recorded.');
    expect(evidenceText({ ...checked({}), state: 'current' })).toBe(
      'Compared with check 4 (read now): the same.',
    );
    expect(evidenceText(undefined)).toBeUndefined();
  });
});

describe('host outcome codes', () => {
  it('are those of the server 2.0 API, in its order', () => {
    expect(HOST_OUTCOME_KINDS).toEqual([
      'changed',
      'not changed',
      'went well',
      'failed',
      'unreachable',
      'stopped',
      'not reached',
    ]);
  });
});
