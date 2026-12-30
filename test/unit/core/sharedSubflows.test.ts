// AFD-60: a subflow copied from another flow, pinned to that flow's version: Add copies it with new
// IDs and its key, Update brings a newer version, Unlink makes it this flow's own, and an edit
// here is named.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import { copyNodes } from '../../../src/core/flow/clipboard';
import { CommandError, type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { refDesign, sharedAround, sharedDesign, subflowsOf } from '../../../src/core/flow/refs';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { sharedSource } from '../../../src/node/sharedRefs';
import { readExample } from './helpers';

const ctx = { newId: createIdFactory() };
const schema = createSchemaValidator();
const run = (text: string, cmd: FlowCommand) => planCommand(text, cmd, ctx);
const doc = (text: string) => parse(text) as FlowDocument;
// The source: os-upgrade's Upgrade OS subflow; the target: edge-baseline in format 2.
const SOURCE = doc(readExample('os-upgrade.flow.yaml'));
const upgradeOs = subflowsOf(SOURCE).find((s) => s.path === 'upgrade-os')?.node as FlowNode;
const TARGET = run(readExample('edge-baseline.flow.yaml'), { kind: 'upgradeFormat' }).text;
const FROM = '../os-upgrade/os-upgrade.flow.yaml#upgrade-os';
const node = (text: string, key: string) =>
  [...buildModel(doc(text)).nodes.values()].find((e) => e.node.key === key)?.node as FlowNode;

describe('shared subflows (AFD-60)', () => {
  it('lists the subflows a flow offers, by key path', () => {
    expect(subflowsOf(SOURCE).map((s) => s.path)).toEqual(['upgrade-os']);
  });

  it('Add copies the subflow with new IDs and its key, pinned to the version; the code generates', () => {
    const r = run(TARGET, { kind: 'addReference', from: FROM, version: 3, source: upgradeOs });
    const copy = node(r.text, 'upgrade-os');
    expect(copy.ref).toEqual({ from: FROM, version: 3, design: sharedDesign(copy) });
    expect(copy.subflow?.nodes?.map((n) => n.key)).toEqual(
      upgradeOs.subflow?.nodes?.map((n) => n.key),
    );
    const sourceIds = new Set(upgradeOs.subflow?.nodes?.map((n) => n.id));
    expect(copy.subflow?.nodes?.some((n) => sourceIds.has(n.id))).toBe(false);
    expect(copy.subflow?.boundary?.in).toBe(copy.subflow?.nodes?.[0]?.id);
    expect(schema(doc(r.text))).toEqual([]);
    expect(validateFlow(doc(r.text)).findings.map((f) => f.code)).not.toContain('shared-edited');
    expect(optionA.generate(doc(r.text), { source: 'x' }).ok).toBe(true);
    // Its level is read-only in the designer: the copy is edited in its source.
    expect(sharedAround(doc(r.text), copy.id)?.key).toBe('upgrade-os');
  });

  it('an edit here is named; Update brings the source back; Unlink keeps the edit', () => {
    const added = run(TARGET, { kind: 'addReference', from: FROM, version: 3, source: upgradeOs });
    const copy = node(added.text, 'upgrade-os');
    const inner = copy.subflow?.nodes?.[0] as FlowNode;
    const edited = run(added.text, {
      kind: 'updateNode',
      id: inner.id,
      patch: { title: 'Stage the image (local)' },
    }).text;
    const warning = validateFlow(doc(edited)).findings.find((f) => f.code === 'shared-edited');
    expect(warning?.message).toContain(`since version 3 of ${FROM}`);
    // A newer source: Update copies it again and pins version 4.
    const newer = structuredClone(upgradeOs);
    (newer.subflow?.nodes?.[0] as FlowNode).title = 'Stage the image and check it';
    const updated = run(edited, {
      kind: 'updateReference',
      id: copy.id,
      version: 4,
      source: newer,
    }).text;
    const after = node(updated, 'upgrade-os');
    expect(after.ref?.version).toBe(4);
    expect(after.subflow?.nodes?.[0]?.title).toBe('Stage the image and check it');
    expect(validateFlow(doc(updated)).findings.map((f) => f.code)).not.toContain('shared-edited');
    // Unlink: the edits stay, the warning and the reference go.
    const unlinked = run(edited, { kind: 'unlinkReference', id: copy.id }).text;
    expect(node(unlinked, 'upgrade-os').ref).toBeUndefined();
    expect(validateFlow(doc(unlinked)).findings.map((f) => f.code)).not.toContain('shared-edited');
  });

  describe("Update keeps what is this flow's own (AFD-558)", () => {
    const source = structuredClone(upgradeOs);
    source.inputs = {
      image: { type: 'string', required: true },
      wait: { type: 'integer', default: 300 },
      old: { type: 'string' },
    };
    const added = run(TARGET, { kind: 'addReference', from: FROM, version: 3, source }).text;
    const id = node(added, 'upgrade-os').id;
    const patch = (text: string, p: Record<string, unknown>) =>
      run(text, { kind: 'updateNode', id, patch: p } as FlowCommand).text;
    const update = (text: string, change: (n: FlowNode) => void = () => {}) => {
      const newer = structuredClone(source);
      change(newer);
      return run(text, { kind: 'updateReference', id, version: 4, source: newer });
    };
    const codes = (text: string) => validateFlow(doc(text)).findings.map((f) => f.code);
    const place = {
      settings: { inventory_target: 'edge', become: true },
      intent: 'The two routers of the north site',
      purpose: 'rollback',
    };
    const wired = {
      image: { type: 'string', required: true, from: 'flow.devices' },
      wait: { type: 'integer', default: 300 },
      old: { type: 'string', from: 'flow.devices' },
    };

    it('giving its inputs a source is use, not an edit of the copy', () => {
      expect(codes(patch(added, { inputs: wired }))).not.toContain('shared-edited');
      // A copy an older version stamped, with the sources in the fingerprint.
      const old = patch(added, { inputs: wired });
      const copy = node(old, 'upgrade-os');
      // Quoted: a fingerprint of digits only would read as a number.
      const stamped = old.replace(/design: .*/, `design: '${refDesign(copy)}'`);
      expect(codes(stamped)).not.toContain('shared-edited');
      // Another type is an edit.
      const typed = { ...wired, image: { type: 'integer', from: 'flow.devices' } };
      expect(codes(patch(added, { inputs: typed }))).toContain('shared-edited');
    });

    it('settings, purpose, switch, note and the sources of its inputs stay; steps are new', () => {
      const r = update(patch(added, { ...place, inputs: wired }), (n) => {
        (n.subflow?.nodes?.[0] as FlowNode).title = 'Stage it';
        n.inputs = {
          ...n.inputs,
          wait: { type: 'integer', default: 600 },
          extra: { type: 'string' },
        };
      });
      const after = node(r.text, 'upgrade-os');
      expect(after).toMatchObject(place);
      expect(after.subflow?.nodes?.[0]?.title).toBe('Stage it');
      expect(after.inputs).toEqual({
        image: wired.image,
        wait: { type: 'integer', default: 600 },
        old: wired.old,
        extra: { type: 'string' },
      });
      expect(codes(r.text)).not.toContain('shared-edited');
      expect(node(update(patch(added, { disabled: true })).text, 'upgrade-os').disabled).toBe(true);
      expect(schema(doc(r.text))).toEqual([]);
    });

    it('says what it could not keep, and what differs', () => {
      const here = patch(added, {
        ...place,
        inputs: { ...wired, wait: { type: 'integer', default: 30 } },
      });
      const r = update(here, (n) => {
        const { old: _old, ...rest } = n.inputs ?? {};
        n.inputs = rest;
        n.settings = { rolling: 2 };
      });
      const after = node(r.text, 'upgrade-os');
      expect(after.inputs?.wait?.default).toBe(30);
      expect(after.settings).toEqual(place.settings);
      const said = r.say?.join('\n') ?? '';
      expect(said).toContain('wait keeps the value it has here');
      expect(said).toContain('no input old, so what this flow gave it (flow.devices) is gone');
      expect(said).toContain('version 4 has rolling 2');
      expect(said).toContain('was changed here since version 3');
      // The kept value is still named as this flow's.
      expect(codes(r.text)).toContain('shared-edited');
      // Nothing of this flow's own: nothing to say.
      expect(update(added).say).toBeUndefined();
    });

    it('a copy pasted with new ids is not called changed', () => {
      const clip = copyNodes(doc(added), [id]);
      const pasted = run(added, { kind: 'pasteNodes', text: clip });
      expect(codes(pasted.text)).not.toContain('shared-edited');
    });
  });

  it('a format 1 source is copied as format 2: no legacy ports land in the read-only level (AFD-62)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'afd62-'));
    try {
      mkdirSync(join(dir, 'os-upgrade'));
      mkdirSync(join(dir, 'edge'));
      writeFileSync(
        join(dir, 'os-upgrade', 'os-upgrade.flow.yaml'),
        readExample('os-upgrade.flow.yaml'),
      );
      const src = sharedSource(join(dir, 'edge', 'edge.flow.yaml'), FROM);
      expect(src.version).toBe(Number(SOURCE.flow.version));
      expect(upgradeOs.ports).toContain('undo');
      const r = run(TARGET, {
        kind: 'addReference',
        from: FROM,
        version: 3,
        source: src.node as FlowNode,
      });
      const copy = node(r.text, 'upgrade-os');
      expect(copy.ports ?? []).not.toContain('undo');
      expect(validateFlow(doc(r.text)).findings.map((f) => f.code)).not.toContain('legacy-port');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('needs format 2 and a free key', () => {
    const v1 = readExample('edge-baseline.flow.yaml');
    expect(() =>
      run(v1, { kind: 'addReference', from: FROM, version: 3, source: upgradeOs }),
    ).toThrow(/format 2|Upgrade Flow Format/);
    const once = run(TARGET, { kind: 'addReference', from: FROM, version: 3, source: upgradeOs });
    expect(() =>
      run(once.text, { kind: 'addReference', from: FROM, version: 3, source: upgradeOs }),
    ).toThrow(CommandError);
  });
});
