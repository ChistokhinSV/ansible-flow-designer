// AFD-395 (server ADR-0040 §2, D4–D5): a subflow saved to a library. The library flow is Start, the
// subflow and End with the subflow's contract as its own; steps that run this repository's files
// are drafts there (`needs`), and what the steps read around the contract is reported (`reads`).
// adoptReference then makes the subflow here the library's copy, keeping everything but `ref`.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { CommandError, type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import { libraryFlowFromSubflow, saveToLibraryRefusal } from '../../../src/core/flow/library';
import { buildModel } from '../../../src/core/flow/model';
import { refDesign, sharedDesign } from '../../../src/core/flow/refs';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { readFixture } from './helpers';

const schema = createSchemaValidator();
const ctx = { newId: createIdFactory() };
const TEXT = readFixture('library-save.flow.yaml');
const DOC = parse(TEXT) as FlowDocument;
const SUB = '01JDKBN0000000000000000003';
const FROM =
  'afs://platform/edge-library/flows/backup-and-verify/backup-and-verify.flow.yaml#backup-and-verify';
const COMMIT = '9f2c1e7ab3d45c60e8a1f2b3c4d5e6f708192a3b';
const run = (text: string, cmd: FlowCommand) => planCommand(text, cmd, ctx);
const nodeOf = (text: string, id: string) =>
  buildModel(parse(text) as FlowDocument).nodes.get(id)?.node as FlowNode;
const saved = () =>
  libraryFlowFromSubflow(DOC, SUB, {
    key: 'backup-and-verify',
    name: 'Backup and verify',
    owner: 'Dana Whitfield',
  });

describe('Save to Library: the library flow (AFD-395, D4)', () => {
  it('is Start, the subflow and End, format 2, version 1, with the contract as its own', () => {
    const { doc, text } = saved();
    expect(doc.schema_version).toBe(2);
    expect(doc.flow).toMatchObject({
      key: 'backup-and-verify',
      name: 'Backup and verify',
      version: 1,
      owner: 'Dana Whitfield',
      goal: 'Save the running config and check the copy',
      outputs: { archive: { type: 'string', from: 'backup-and-verify.archive' } },
    });
    // The contract's inputs, and a hosts input to seed Start.
    expect(doc.flow.inputs).toEqual({
      site: { type: 'string', required: true },
      devices: { type: 'host_list', required: true, targets: true },
    });
    expect(doc.nodes.map((n) => [n.key, n.type])).toEqual([
      ['start', 'start'],
      ['backup-and-verify', 'subflow'],
      ['done', 'end'],
      ['failed', 'end'],
    ]);
    // Inside, the subflow reads the flow's input; its steps keep their ids.
    const sub = doc.nodes[1] as FlowNode;
    expect(sub.id).toBe(SUB);
    expect(sub.inputs?.site?.from).toBe('flow.site');
    expect(sub.subflow?.nodes?.map((n) => n.id)).toEqual(
      DOC.nodes[2]?.subflow?.nodes?.map((n) => n.id),
    );
    // A valid flow: the schema has nothing to say, the checks no errors, every port is wired.
    expect(schema(doc)).toEqual([]);
    expect(validateFlow(doc).findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(parse(text)).toEqual(doc);
  });

  it('steps that run files of this repository are drafts there, and listed as needs', () => {
    const { doc, needs } = saved();
    expect(needs).toEqual([
      { step: 'save-config', title: 'Save config', kind: 'playbook', path: 'playbooks/backup.yml' },
      { step: 'write-banner', title: 'Write banner', kind: 'file', path: 'templates/banner.j2' },
      { step: 'verify-copy', title: 'Verify copy', kind: 'role', path: 'verify_backup' },
    ]);
    const status = Object.fromEntries(
      (doc.nodes[1]?.subflow?.nodes ?? []).map((n) => [n.key, n.status]),
    );
    expect(status).toEqual({
      'save-config': 'draft',
      'write-banner': 'draft',
      'verify-copy': 'draft',
      report: 'implemented',
    });
    expect(doc.nodes[1]?.status).toBe('draft');
  });

  it('reports what steps read around the contract', () => {
    expect(saved().reads).toEqual([
      { step: 'write-banner', title: 'Write banner', name: 'pre-checks.facts', from: 'pre-checks' },
      { step: 'write-banner', title: 'Write banner', name: 'backup_path', from: 'flow' },
    ]);
  });

  it('gives the fingerprint the subflow keeps here as the library copy', () => {
    expect(saved().design).toBe(refDesign(nodeOf(TEXT, SUB)));
  });
});

describe('adoptReference (AFD-395, D5)', () => {
  const adopt = (text: string, design = saved().design) =>
    run(text, {
      kind: 'adoptReference',
      node: SUB,
      ref: { from: FROM, version: 1, design, commit: COMMIT },
      source: saved().doc.nodes[1],
    });

  it('makes the subflow the library copy, keeping id, key, wires and inner steps', () => {
    const after = adopt(TEXT).text;
    const before = parse(TEXT) as FlowDocument;
    const now = parse(after) as FlowDocument;
    const node = nodeOf(after, SUB);
    expect(node.ref).toEqual({
      from: FROM,
      version: 1,
      design: sharedDesign(node),
      commit: COMMIT,
    });
    expect(node.key).toBe('backup-and-verify');
    expect(now.edges).toEqual(before.edges);
    // Pause points name the inner steps by id: the ids stay, so the points do.
    expect(node.subflow).toEqual(nodeOf(TEXT, SUB).subflow);
    expect(schema(now)).toEqual([]);
    // Not an edited copy: the fingerprint is the subflow as it is.
    expect(validateFlow(now).findings.filter((f) => f.code === 'shared-edited')).toEqual([]);
    // One edit, the ref: taking it away gives the file back as it was (Ctrl+Z is that one step).
    expect(run(after, { kind: 'unlinkReference', id: SUB }).text).toBe(TEXT);
  });

  it('refuses a subflow changed since it was saved, a copy, and a wrong source', () => {
    expect(() => adopt(TEXT, 'deadbeef')).toThrow(/changed since it was saved to the library/);
    expect(() => adopt(adopt(TEXT).text)).toThrow(CommandError);
    expect(() =>
      run(TEXT, {
        kind: 'adoptReference',
        node: SUB,
        ref: { from: FROM, version: 1, design: saved().design },
        source: { ...(saved().doc.nodes[1] as FlowNode), key: 'other' },
      }),
    ).toThrow(/not backup-and-verify/);
    expect(() =>
      run(TEXT, {
        kind: 'adoptReference',
        node: SUB,
        ref: { from: FROM, version: 1, design: saved().design, commit: 'main' },
      }),
    ).toThrow(/not a commit/);
  });
});

describe('Save to Library… offered (AFD-395, D6)', () => {
  it('is refused on a library copy, a subflow with an error, and a subflow with no steps', () => {
    const model = buildModel(DOC);
    expect(saveToLibraryRefusal(model, SUB)).toBeUndefined();
    const copy = buildModel(
      parse(
        run(TEXT, {
          kind: 'adoptReference',
          node: SUB,
          ref: { from: FROM, version: 1, design: saved().design },
        }).text,
      ) as FlowDocument,
    );
    expect(saveToLibraryRefusal(copy, SUB)).toBe('Already from the library');
    // An error on a step inside counts.
    expect(saveToLibraryRefusal(model, SUB, new Set(['01JDKBN0000000000000000005']))).toBe(
      'The subflow has an error: fix it first',
    );
    expect(saveToLibraryRefusal(model, '01JDKBN0000000000000000002')).toBe(
      'Only a subflow can be saved to a library',
    );
  });
});
