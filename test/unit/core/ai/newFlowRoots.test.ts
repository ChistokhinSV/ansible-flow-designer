// With several folders open, flow_list writes a flow as `<folder>/<path>`: a new flow at such a path
// belongs in that folder.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { flowNew } from '../../../../src/core/ai/handlers';
import { createIdFactory } from '../../../../src/core/flow/ids';
import { createSchemaValidator } from '../../../../src/core/flow/schema';
import { FsFlowIO } from '../../../../src/mcp/fsIO';

const base = mkdtempSync(join(tmpdir(), 'afd-roots-'));
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('flow_new with several folders', () => {
  it('a path that starts with a folder goes into that folder, not into one of its name', async () => {
    const roots = ['network', 'servers'].map((name) => join(base, name));
    for (const r of roots) mkdirSync(r, { recursive: true });
    const io = new FsFlowIO(roots, createSchemaValidator(), createIdFactory());
    for (const name of ['network', 'servers']) {
      const made = await flowNew(io, { path: `${name}/flows/ntp/ntp.flow.yaml`, name: 'NTP' });
      expect(made.isError, made.text).toBeFalsy();
      expect(existsSync(join(base, name, 'flows/ntp/ntp.flow.yaml'))).toBe(true);
      expect(existsSync(join(base, 'network', name))).toBe(false);
    }
    // Without one it goes to the first folder, as before.
    await flowNew(io, { path: 'flows/dns/dns.flow.yaml', name: 'DNS' });
    expect(existsSync(join(base, 'network/flows/dns/dns.flow.yaml'))).toBe(true);
  });
});
