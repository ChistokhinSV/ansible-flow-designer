// AFD-395 (server ADR-0040 D6): Save to Library… in a subflow's menu and Details, only where the
// host sets config.saveToLibrary; it sends `saveToLibrary` with the subflow's id and changes
// nothing itself. Without the flag (VS Code) neither shows.
import { act, cleanup, render, screen } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import { libraryFlowFromSubflow } from '../../../src/core/flow/library';
import { buildModel } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import type { FlowDocument } from '../../../src/core/flow/types';
import { Details } from '../../../src/webview/details/Details';
import { CanvasContextMenu } from '../../../src/webview/menu/CanvasContextMenu';
import { useUi } from '../../../src/webview/store';
import { readFixture } from '../core/helpers';
import { posted } from './setup';

const TEXT = readFixture('library-save.flow.yaml');
const SUB = '01JDKBN0000000000000000003';
const INNER = '01JDKBN0000000000000000005';

function show(text: string, findings: { node: string; severity: 'error' }[] = []) {
  const doc = parse(text) as FlowDocument;
  act(() =>
    useUi.getState().setSnapshot({
      docVersion: 1,
      doc,
      stale: false,
      findings: findings.map((f) => ({ ...f, code: 'x', message: 'x', path: [] })),
      openPorts: openFailPorts(buildModel(doc)),
      autoPositions: {},
    }),
  );
}

const menuOn = (id: string) => {
  render(
    <ReactFlowProvider>
      <CanvasContextMenu />
    </ReactFlowProvider>,
  );
  act(() => useUi.getState().openContextMenu({ target: { kind: 'node', id }, x: 10, y: 10 }));
};
const item = () => screen.queryByRole('menuitem', { name: /Save to Library/ });

beforeEach(() => {
  posted.length = 0;
  useUi.setState({
    mode: 'design',
    level: 'root',
    viewer: false,
    contextMenu: null,
    selection: {},
    saveToLibrary: false,
  });
  show(TEXT);
});
afterEach(cleanup);

describe('Save to Library… (AFD-395)', () => {
  it('without config.saveToLibrary (VS Code), neither the menu nor Details offers it', () => {
    menuOn(SUB);
    expect(screen.getByRole('menuitem', { name: /Dissolve Subflow/ })).toBeTruthy();
    expect(item()).toBeNull();
    cleanup();
    render(<Details id={SUB} />);
    expect(document.querySelector('[data-save-to-library]')).toBeNull();
  });

  it('with it, the subflow menu sends saveToLibrary with the subflow id and changes nothing', () => {
    act(() => useUi.getState().setSaveToLibrary(true));
    menuOn(SUB);
    const save = item() as HTMLElement;
    expect(save.getAttribute('aria-disabled')).not.toBe('true');
    act(() => save.click());
    expect(posted).toEqual([{ type: 'saveToLibrary', nodeId: SUB }]);
  });

  it('Details offers it too; on a library copy and a subflow with an error it says why not', () => {
    act(() => useUi.getState().setSaveToLibrary(true));
    render(<Details id={SUB} />);
    const button = screen.getByRole('button', { name: /Save to Library/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    act(() => button.click());
    expect(posted).toEqual([{ type: 'saveToLibrary', nodeId: SUB }]);
    cleanup();

    show(TEXT, [{ node: INNER, severity: 'error' }]);
    render(<Details id={SUB} />);
    const blocked = screen.getByRole('button', { name: /Save to Library/ }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    expect(blocked.title).toBe('The subflow has an error: fix it first');
    cleanup();

    const doc = parse(TEXT) as FlowDocument;
    const { design } = libraryFlowFromSubflow(doc, SUB, { key: 'backup', name: 'Backup' });
    const copy = planCommand(
      TEXT,
      {
        kind: 'adoptReference',
        node: SUB,
        ref: {
          from: 'afs://platform/edge-library/flows/backup/backup.flow.yaml#backup-and-verify',
          version: 1,
          design,
        },
      },
      { newId: createIdFactory() },
    ).text;
    show(copy);
    menuOn(SUB);
    expect(item()?.textContent).toContain('Already from the library');
  });
});
