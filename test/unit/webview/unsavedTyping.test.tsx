// AFD-505: text typed in a canvas field was lost without a word: another person's change to the same
// field replaced it, a save the server refused (or did not answer) was gone once another step was
// shown, and a page could be reloaded over it. The typing now stays until it is saved or dropped,
// nothing is written over a value stored meanwhile, and a web page is told what is not saved.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowCommand } from '../../../src/core/flow/commands';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { HostMessage, WebviewMessage } from '../../../src/core/protocol';
import { App } from '../../../src/webview/App';
import { setTransport } from '../../../src/webview/bus';
import { useUi } from '../../../src/webview/store';

const ONE = '01HZ0000000000000000000001';
const TWO = '01HZ0000000000000000000002';
const NOTE = '01HZ0000000000000000000003';

interface Intents {
  one?: string;
  two?: string;
  title?: string;
  when?: string;
  message?: string;
  throttle?: number;
  note?: string;
}
const flow = (i: Intents = {}): FlowDocument =>
  ({
    format: 2,
    flow: { id: '01HZ00000000000000000000F0', key: 'backup', name: 'Backup', version: 1 },
    nodes: [
      {
        id: ONE,
        key: 'one',
        type: 'task',
        title: i.title ?? 'Read the version',
        intent: i.one ?? 'first',
        impl: {
          kind: 'module',
          ref: 'ansible.builtin.ping',
          keywords: { when: i.when ?? 'site == "a"', throttle: i.throttle ?? 1 },
        },
      },
      { id: TWO, key: 'two', type: 'approval', title: 'Ask Dana', intent: i.two ?? 'second' },
    ],
    edges: [],
    annotations: [{ id: NOTE, kind: 'note', text: i.note ?? 'why', x: 0, y: 0 }],
  }) as unknown as FlowDocument;

const posted: WebviewMessage[] = [];
let say: (m: HostMessage) => void = () => {};
let version = 0;
const tell = (m: HostMessage) => act(async () => say(m));
const stored = (i: Intents) =>
  tell({
    type: 'snapshot',
    snapshot: {
      docVersion: ++version,
      doc: flow(i),
      stale: false,
      findings: [],
      openPorts: [],
      autoPositions: {},
    },
  } as unknown as HostMessage);
type Sent = Extract<WebviewMessage, { type: 'command' }>;
const commands = () => posted.filter((m): m is Sent => m.type === 'command');
const patches = () => commands().map((m) => (m.command as FlowCommand & { patch: unknown }).patch);
const answer = (error?: string) => {
  const last = commands().at(-1) as Sent;
  return tell({ type: 'ack', reqId: last.reqId, ok: !error, ...(error ? { error } : {}) });
};
const unsaved = () => {
  const told = posted.filter((m) => m.type === 'unsavedText').at(-1);
  return told?.type === 'unsavedText' ? told.texts : [];
};
const leaving = () => {
  const e = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
};
const pick = (node: string) => act(() => useUi.getState().select({ node }));
const field = () => screen.getByLabelText('What it does') as HTMLTextAreaElement;
const type = (el: HTMLElement, value: string) => {
  el.focus();
  fireEvent.change(el, { target: { value } });
};

const api = globalThis as unknown as { acquireVsCodeApi?: unknown };
const vscode = api.acquireVsCodeApi;
beforeEach(async () => {
  posted.length = 0;
  setTransport({
    post: (m) => posted.push(m),
    subscribe(listener) {
      say = listener;
      return () => {};
    },
    getState: () => undefined,
    setState: () => {},
  });
  delete api.acquireVsCodeApi;
  useUi.setState({ snapshot: null, selection: {}, mode: 'design', detailsTab: 'general' });
  render(<App />);
  await stored({});
  pick(ONE);
});
afterEach(async () => {
  cleanup();
  (await import('../../../src/webview/typed').catch(() => undefined))?.forgetTyped();
  api.acquireVsCodeApi = vscode;
});
vi.setConfig({ testTimeout: 60_000 });

describe('AFD-505: typing that is not saved', () => {
  it('stays when another person changes the same field, and neither text is written over the other', async () => {
    type(field(), 'first, then mine');
    await stored({ two: 'X' });
    await stored({ title: 'Read it' });
    expect(field().value).toBe('first, then mine');
    expect(screen.queryByText(/changed elsewhere/)).toBeNull();

    await stored({ title: 'Read it', one: 'DANA' });
    expect(field().value).toBe('first, then mine');
    expect(screen.getByText(/changed elsewhere while you typed/).textContent).toContain('DANA');
    // Leaving the field does not write over the other person's text.
    fireEvent.blur(field());
    fireEvent.keyDown(field(), { key: 'Enter', ctrlKey: true });
    expect(commands()).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Save Mine' }));
    expect(patches()).toEqual([{ intent: 'first, then mine' }]);
    await answer();
    await stored({ one: 'first, then mine' });
    expect(screen.queryByText(/changed elsewhere/)).toBeNull();

    // The other choice.
    type(field(), 'again mine');
    await stored({ one: 'DANA again' });
    fireEvent.click(screen.getByRole('button', { name: 'Take Theirs' }));
    expect(field().value).toBe('DANA again');
    fireEvent.blur(field());
    expect(commands()).toHaveLength(1);
    // A field nobody types in follows the flow, as before.
    await stored({ one: 'DANA last' });
    expect(field().value).toBe('DANA last');
  });

  it('is kept when the save is refused, named while another step is shown, and saved again', async () => {
    type(field(), 'typed offline');
    fireEvent.blur(field());
    pick(TWO);
    await answer('The server does not answer');
    const note = document.querySelector('[data-unsaved-note]') as HTMLElement;
    expect(note.textContent).toContain('What it does of Read the version');
    expect(field().value).toBe('second');

    fireEvent.click(within(note).getByRole('button', { name: 'Open' }));
    expect(field().value).toBe('typed offline');
    expect(document.querySelector('[data-unsaved-note]')).toBeNull();
    expect(document.querySelector('[data-typed-note]')?.textContent).toContain(
      'Not saved: The server does not answer',
    );
    // Not sent again by itself, only when asked.
    fireEvent.blur(field());
    expect(commands()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(patches()).toEqual([{ intent: 'typed offline' }, { intent: 'typed offline' }]);
    await answer();
    await stored({ one: 'typed offline' });
    expect(document.querySelector('[data-typed-note]')).toBeNull();
  });

  it('goes on after Enter without taking its own save for another person’s change', async () => {
    const title = () => screen.getByLabelText('Title') as HTMLInputElement;
    type(title(), 'Read ');
    fireEvent.keyDown(title(), { key: 'Enter' });
    type(title(), 'Read all');
    // Stored as the flow writes it, before the answer comes.
    await stored({ title: 'Read' });
    await answer();
    expect(title().value).toBe('Read all');
    expect(document.querySelector('[data-typed-note]')).toBeNull();
    fireEvent.blur(title());
    expect(patches().at(-1)).toEqual({ title: 'Read all' });
  });

  it('holds for expressions and the keywords box too', async () => {
    act(() => useUi.getState().setDetailsTab('execution'));
    const box = document.querySelector('[data-keywords] textarea') as HTMLTextAreaElement;
    type(box, 'throttle: 5');
    await stored({ throttle: 2 });
    const now = () => document.querySelector('[data-keywords] textarea') as HTMLTextAreaElement;
    expect(now().value).toBe('throttle: 5');
    fireEvent.blur(now());
    expect(commands()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Take Theirs' }));
    expect(now().value).toBe('throttle: 2');
  });

  it('holds for a message with a dialog of its own', async () => {
    pick(TWO);
    const box = () => {
      for (const tab of ['general', 'binding', 'execution', 'io'] as const) {
        const at = document.querySelector('[data-template-field="Message"] textarea');
        if (at) return at as HTMLTextAreaElement;
        act(() => useUi.getState().setDetailsTab(tab));
      }
      return document.querySelector(
        '[data-template-field="Message"] textarea',
      ) as HTMLTextAreaElement;
    };
    type(box(), 'Go on?');
    fireEvent.blur(box());
    expect(commands()).toHaveLength(1);
    await answer('The server does not answer');
    expect(box().value).toBe('Go on?');
    // Opened large, it starts from what was typed.
    fireEvent.click(screen.getByRole('button', { name: 'Expand Message' }));
    const large = document.querySelector('[data-text-dialog] textarea') as HTMLTextAreaElement;
    expect(large.value).toBe('Go on?');
    type(large, 'Go on now?');
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(JSON.stringify(patches().at(-1))).toContain('Go on now?');
    await answer();
    expect(document.querySelector('[data-typed-note]')).toBeNull();
  });

  it('a title typed on the canvas and refused is kept in the step’s Title', async () => {
    act(() => useUi.getState().setRenaming(ONE));
    const input = screen.getByLabelText('Node title') as HTMLInputElement;
    type(input, 'Read twice');
    fireEvent.keyDown(input, { key: 'Enter' });
    await answer('The server does not answer');
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Read twice');
  });

  it('two fields changed one after the other both say what they were made from', () => {
    act(() => useUi.getState().setDetailsTab('execution'));
    const delegate = screen.getByLabelText(/^Delegate to/) as HTMLInputElement;
    type(delegate, 'localhost');
    // The click leaves the first field, and nothing of it came back yet.
    fireEvent.blur(delegate);
    fireEvent.click(screen.getByLabelText(/^Run once/));
    const sent = commands().map((m) => m.command as Extract<FlowCommand, { kind: 'updateNode' }>);
    const was = { when: 'site == "a"', throttle: 1 };
    expect(sent.map((c) => c.was?.keywords)).toEqual([was, was]);
    expect(sent[0]?.patch.keywords).toEqual({ ...was, delegate_to: 'localhost' });
  });

  it('a condition the field cannot take stays, says why, and is named once another step is shown', async () => {
    act(() => useUi.getState().setDetailsTab('execution'));
    const when = () => screen.getByLabelText(/^Run when/) as HTMLElement;
    const text = () => when().textContent;
    const typeWhen = (words: string) => {
      when().focus();
      when().textContent = words;
      fireEvent.input(when());
    };
    typeWhen('{{ site == "b" }}');
    fireEvent.blur(when());
    expect(commands()).toEqual([]);
    expect(text()).toBe('{{ site == "b" }}');
    expect(document.querySelector('[data-typed-note]')?.textContent).toMatch(/Not saved: .+/);
    pick(TWO);
    expect(document.body.textContent).toMatch(/Run when/);
    pick(ONE);
    act(() => useUi.getState().setDetailsTab('execution'));
    expect(text()).toBe('{{ site == "b" }}');
    // Corrected, it goes.
    typeWhen('site == "b"');
    fireEvent.blur(when());
    expect(JSON.stringify(patches())).toContain('site == \\"b\\"');
  });

  it('a variable typed and not added is still there after another step', async () => {
    act(() => useUi.getState().setDetailsTab('execution'));
    const name = () => screen.getAllByLabelText(/New .*name|^Name$/)[0] as HTMLInputElement;
    type(name(), 'region');
    pick(TWO);
    pick(ONE);
    act(() => useUi.getState().setDetailsTab('execution'));
    expect(name().value).toBe('region');
  });

  it('a title or note being typed is saved when it goes from the screen', async () => {
    act(() => useUi.getState().setRenaming(ONE));
    type(screen.getByLabelText('Node title'), 'Read twice');
    // The canvas shows something else without the field being left.
    act(() => useUi.setState({ renaming: null }));
    expect(patches()).toEqual([{ title: 'Read twice' }]);
    await answer();
    act(() => useUi.getState().editAnnotation(NOTE));
    type(screen.getByLabelText(/Annotation text/), 'because of the NOC');
    act(() => useUi.setState({ editingAnnotation: null }));
    expect(patches().at(-1)).toEqual({ text: 'because of the NOC' });
  });

  it('is told to the page around the canvas, and asked about before a reload', async () => {
    expect(leaving()).toBe(false);
    type(field(), 'secret words');
    expect(unsaved()).toEqual([{ field: 'What it does', node: ONE, state: 'typed' }]);
    expect(JSON.stringify(unsaved())).not.toContain('secret words');
    expect(leaving()).toBe(true);
    fireEvent.blur(field());
    expect(unsaved()).toEqual([{ field: 'What it does', node: ONE, state: 'saving' }]);
    await answer('The server does not answer');
    expect(unsaved()).toEqual([{ field: 'What it does', node: ONE, state: 'refused' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Drop Mine' }));
    expect(unsaved()).toEqual([]);
    expect(leaving()).toBe(false);
    expect(field().value).toBe('first');
  });

  it('VS Code is told nothing and asks nothing', () => {
    api.acquireVsCodeApi = vscode;
    type(field(), 'mine');
    expect(posted.filter((m) => m.type === 'unsavedText')).toEqual([]);
    expect(leaving()).toBe(false);
  });
});
