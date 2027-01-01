// AFD-538: one error while drawing left an empty page, and the text typed in it was gone.
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { HostMessage, WebviewMessage } from '../../../src/core/protocol';
import { type MountedDesigner, mount } from '../../../src/webview/mount';
import { useUi } from '../../../src/webview/store';
import { forgetTyped } from '../../../src/webview/typed';

const ONE = '01HZ0000000000000000000001';
const TWO = '01HZ0000000000000000000002';
/** What no component can draw, as a host of another version may send it. */
const BAD = { text: 'not a text' };

const flow = (two: Record<string, unknown> = {}): FlowDocument =>
  ({
    format: 2,
    flow: { id: '01HZ00000000000000000000F0', key: 'backup', name: 'Backup', version: 1 },
    nodes: [
      { id: ONE, key: 'one', type: 'task', title: 'Read the version', intent: 'first' },
      { id: TWO, key: 'two', type: 'task', title: 'Save it', intent: 'second', ...two },
    ],
    edges: [],
  }) as unknown as FlowDocument;

// As in a web page: VS Code's own webview function would name VS Code as the host.
const api = globalThis as unknown as { acquireVsCodeApi?: unknown };
const vscode = api.acquireVsCodeApi;
const posted: WebviewMessage[] = [];
let say: (m: HostMessage) => void = () => {};
let version = 0;
let designer: MountedDesigner;
const stored = (doc: FlowDocument) =>
  act(async () =>
    say({
      type: 'snapshot',
      snapshot: {
        docVersion: ++version,
        doc,
        stale: false,
        findings: [],
        openPorts: [],
        autoPositions: {},
      },
    } as unknown as HostMessage),
  );
const pick = (node: string) => act(async () => useUi.getState().select({ node }));
const field = () => screen.getByLabelText<HTMLTextAreaElement>('What it does');
const failed = () => document.querySelector<HTMLElement>('[data-draw-error]');

beforeEach(async () => {
  posted.length = 0;
  delete api.acquireVsCodeApi;
  // React reports each caught error on the console.
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const el = document.body.appendChild(document.createElement('div'));
  await act(async () => {
    designer = mount(el, {
      transport: {
        post: (m) => posted.push(m),
        subscribe(listener) {
          say = listener;
          return () => {};
        },
        getState: () => undefined,
        setState: () => {},
      },
    });
  });
  await stored(flow());
  await pick(ONE);
});
afterEach(async () => {
  await act(async () => designer.unmount());
  cleanup();
  document.body.replaceChildren();
  forgetTyped();
  vi.restoreAllMocks();
  api.acquireVsCodeApi = vscode;
});

describe('AFD-538: an error while drawing', () => {
  it('leaves a message with the typed text, and Draw Again brings the designer and the text back', async () => {
    fireEvent.change(field(), { target: { value: 'typed, not saved' } });
    await stored(flow({ title: BAD }));
    const message = failed();
    expect(message?.dataset.drawError).toBe('designer');
    expect(message?.querySelector('[data-typed-text]')?.textContent).toContain('typed, not saved');
    // A reload still asks first.
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);

    const ready = () => posted.filter((m) => m.type === 'ready').length;
    const before = ready();
    fireEvent.click(screen.getByRole('button', { name: 'Draw Again' }));
    expect(ready()).toBe(before + 1);
    await stored(flow());
    expect(failed()).toBeNull();
    const note = document.querySelector('[data-unsaved-note]') as HTMLElement;
    fireEvent.click(within(note).getByRole('button', { name: 'Open' }));
    expect(field().value).toBe('typed, not saved');
  });

  it('in the side panel leaves the canvas, and another step is drawn', async () => {
    await stored(flow({ status: BAD }));
    await pick(TWO);
    expect(failed()?.dataset.drawError).toBe('panel');
    expect(document.querySelector('.react-flow')).not.toBeNull();
    await pick(ONE);
    expect(failed()).toBeNull();
    expect(field().value).toBe('first');
  });
});
