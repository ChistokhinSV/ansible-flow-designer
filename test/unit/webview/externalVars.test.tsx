// AFD-443: flow.external_vars had no editor: the flow description lists the variables set outside
// the flow with where each comes from, and adds, changes and removes them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { FlowCommand } from '../../../src/core/flow/commands';
import { planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import type { FlowDocument } from '../../../src/core/flow/types';
import { FlowDescription } from '../../../src/webview/panels/FlowDescription';
import { useUi } from '../../../src/webview/store';
import { posted } from './setup';

const TEXT = readFileSync(join(__dirname, '../../../samples/firewall-upgrade.flow.yaml'), 'utf8');
const show = (doc: FlowDocument) =>
  act(() =>
    useUi.getState().setSnapshot({
      docVersion: 1,
      doc,
      stale: false,
      findings: [],
      openPorts: openFailPorts(buildModel(doc)),
      autoPositions: {},
    }),
  );
const commands = () =>
  posted
    .filter((m) => (m as { type: string }).type === 'command')
    .map((m) => (m as { command: FlowCommand }).command);

beforeEach(() => {
  posted.length = 0;
  useUi.setState({ snapshot: null });
});
afterEach(cleanup);

describe('External variables in the flow description (AFD-443)', () => {
  it('adds a variable with where it is set; the edit is the one the flow file takes', () => {
    show(parse(TEXT) as FlowDocument);
    render(<FlowDescription />);
    fireEvent.click(screen.getByText('External variables'));
    const name = screen.getByLabelText('New external variable') as HTMLInputElement;
    // Not a variable name: said, and nothing is added.
    fireEvent.change(name, { target: { value: 'ntp server' } });
    expect(screen.getByText('A variable name: letters, digits and _')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Add variable' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.change(name, { target: { value: 'ntp_server' } });
    fireEvent.change(screen.getByLabelText('Where it is set'), {
      target: { value: 'group_vars/all' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    const sent = commands();
    expect(sent).toEqual([
      { kind: 'updateFlow', patch: { external_vars: { ntp_server: 'group_vars/all' } } },
    ]);
    const after = planCommand(TEXT, sent[0] as FlowCommand, { newId: createIdFactory() }).text;
    expect(parseFlow(after).doc?.flow.external_vars).toEqual({ ntp_server: 'group_vars/all' });
    expect(name.value).toBe('');
  });

  it('lists what the flow has, changes where one is set and removes one', () => {
    const doc = parse(TEXT) as FlowDocument;
    doc.flow.external_vars = { ntp_server: 'group_vars/all', site_code: 'the inventory' };
    show(doc);
    render(<FlowDescription />);
    expect(screen.getByText('External variables (2)')).toBeTruthy();
    const where = screen.getByLabelText('Where ntp_server is set') as HTMLInputElement;
    expect(where.value).toBe('group_vars/all');
    fireEvent.change(where, { target: { value: 'extra vars' } });
    fireEvent.blur(where);
    fireEvent.click(screen.getByRole('button', { name: 'Remove site_code' }));
    expect(commands()).toEqual([
      { kind: 'updateFlow', patch: { external_vars: { ntp_server: 'extra vars' } } },
      { kind: 'updateFlow', patch: { external_vars: { site_code: null } } },
    ]);
    // A name listed already is not added twice.
    fireEvent.change(screen.getByLabelText('New external variable'), {
      target: { value: 'site_code' },
    });
    expect(screen.getByText('site_code is listed already')).toBeTruthy();
  });
});
