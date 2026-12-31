// M5 (AFD-8): node properties page (mockup 11): find a module, read its docs, configure it with
// input chips, and save the binding as one setBinding command.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { CatalogPlugin, CollectionFile, SearchHit } from '../../../src/core/catalog/types';
import type { FlowCommand } from '../../../src/core/flow/commands';
import { buildModel } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import type { CatalogRequest, HostMessage, Snapshot } from '../../../src/core/protocol';
import { Details } from '../../../src/webview/details/Details';
import { useUi } from '../../../src/webview/store';
import { posted } from './setup';

const FIXTURES = join(__dirname, '../../fixtures/catalog/files');
const ios = JSON.parse(
  readFileSync(join(FIXTURES, 'cisco.ios@9.0.3.json'), 'utf8'),
) as CollectionFile;
const pluginOf = (fqcn: string) => ios.plugins.find((p) => p.fqcn === fqcn) as CatalogPlugin;

const doc = parse(
  readFileSync(join(__dirname, '../../../examples/os-upgrade.flow.yaml'), 'utf8'),
) as FlowDocument;
const nodeOf = (key: string): FlowNode => {
  for (const { node } of buildModel(doc).nodes.values()) if (node.key === key) return node;
  throw new Error(key);
};

function snapshotOf(d: FlowDocument): Snapshot {
  return {
    docVersion: 1,
    doc: d,
    stale: false,
    findings: [],
    openPorts: openFailPorts(buildModel(d)),
    autoPositions: {},
  };
}

const host = (m: HostMessage) =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: m }));
  });

/** Answers every catalog request posted so far that has not been answered yet. */
let answered = 0;
async function answer(reply: (r: CatalogRequest) => unknown) {
  // Requests go out on a timer (typing debounce).
  await act(() => new Promise((r) => setTimeout(r, 5)));
  const requests = posted
    .slice(answered)
    .filter(
      (m): m is { type: 'catalog'; reqId: number; request: CatalogRequest } =>
        (m as { type: string }).type === 'catalog',
    );
  answered = posted.length;
  for (const m of requests)
    host({ type: 'catalogReply', reqId: m.reqId, ok: true, result: reply(m.request) });
  await act(async () => {});
}

const catalog = (r: CatalogRequest): unknown => {
  if (r.op === 'doc') return { ...pluginOf(r.fqcn), collection_version: '9.0.3' };
  if (r.op === 'search')
    return ios.plugins.map(
      (p): SearchHit => ({
        fqcn: p.fqcn,
        type: 'module',
        collection: p.collection,
        short_description: p.short_description,
        score: 1,
        match: '',
        badges: ['check-mode'],
        dimmed: false,
      }),
    );
  return [];
};

const commands = () =>
  posted
    .filter((m) => (m as { type: string }).type === 'command')
    // What whole keywords were made from goes along; unsavedTyping.test.tsx looks at it.
    .map((m) => {
      const { was: _was, ...command } = (m as { command: FlowCommand & { was?: unknown } }).command;
      return command as FlowCommand;
    });

beforeEach(() => {
  posted.length = 0;
  answered = 0;
  useUi.setState({
    snapshot: null,
    detailsTab: 'general',
    pendingBinding: null,
    leave: null,
    catalog: { state: 'ready', environment: 'docker: afd-ee:2.19', platforms: ['cisco.ios'] },
  });
  act(() => useUi.getState().setSnapshot(snapshotOf(doc)));
});
afterEach(cleanup);

function open(key: string) {
  const id = nodeOf(key).id;
  act(() => useUi.getState().openDetails(id, 'binding'));
  render(<Details id={id} />);
  return id;
}

/** Puts `text` in a chip field with the caret at its end, as typing its last character would. */
function typeInto(el: HTMLElement, text: string) {
  el.focus();
  el.textContent = text;
  const range = document.createRange();
  range.setStart(el.firstChild as Text, text.length);
  range.collapse(true);
  const sel = window.getSelection() as Selection;
  sel.removeAllRanges();
  sel.addRange(range);
  fireEvent.input(el, { data: text.slice(-1), inputType: 'insertText' });
}

/** Opens a fold of the Binding tab by its summary (AFD-80) and waits for its toggle event. */
async function unfold(region: string): Promise<HTMLElement> {
  const section = screen.getByRole('region', { name: region });
  const details = section.querySelector('details') as HTMLDetailsElement;
  if (!details.open) {
    fireEvent.click(details.querySelector('summary') as HTMLElement);
    await act(() => new Promise((r) => setTimeout(r, 0)));
  }
  expect(details.open).toBe(true);
  return section;
}

describe('Details: Binding (AFD-43)', () => {
  it('shows the bound module, its docs and the configured parameters with input chips', async () => {
    open('set-boot-variable');
    await answer(catalog);
    // AFD-43: the Details panel, docked, on the Binding tab.
    expect(screen.getByRole('heading', { name: 'Set boot variable' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Binding' }).getAttribute('aria-selected')).toBe('true');
    // AFD-80: bound, the tab starts at Configure; Change Module and About are closed folds.
    const regions = [...document.querySelectorAll('.afd-impl > section')].map((r) =>
      r.getAttribute('aria-label'),
    );
    expect(regions).toEqual(['Configure', 'Change module', 'About']);
    const change = screen.getByRole('region', { name: 'Change module' });
    expect(change.querySelector('details')?.open).toBe(false);
    // Closed, Change Module renders no search box and asks the catalog nothing.
    expect(change.querySelector('[data-catalog-search]')).toBeNull();
    expect(posted.some((m) => (m as { request?: CatalogRequest }).request?.op === 'search')).toBe(
      false,
    );
    const understand = await unfold('About');
    expect(within(understand).getByText('cisco.ios.ios_config', { selector: 'h3' })).toBeTruthy();
    expect(within(understand).getByText(/cisco.ios 9.0.3/)).toBeTruthy();
    // AFD-588: a description is a paragraph below its title line, not a narrow table column.
    const described = within(understand).getByText('When to copy running-config to startup-config');
    expect(described.tagName).toBe('P');
    expect(described.closest('li')?.textContent).toMatch(/^save_when/);
    expect(understand.querySelector('table')).toBeNull();
    const configure = screen.getByRole('region', { name: 'Configure' });
    const lines = configure.querySelector('[data-param="lines"]') as HTMLElement;
    expect(lines.querySelector('[data-ref="target_image"]')?.textContent).toBe('target_image');
    expect(within(configure).getByText('target_image comes from flow inputs')).toBeTruthy();
    expect(configure.querySelector('[data-binding-preview]')?.textContent).toContain(
      'save_when: modified',
    );
    // Nothing changed yet: nothing saved.
    expect(commands()).toEqual([]);
    // AFD-44: "+" on a docs row adds that parameter to Configure.
    const add = understand.querySelector<HTMLButtonElement>('[data-add-param]:not([disabled])');
    const name = add?.dataset.addParam as string;
    expect(configure.querySelector(`[data-param="${name}"]`)).toBeNull();
    fireEvent.click(add as HTMLButtonElement);
    expect(configure.querySelector(`[data-param="${name}"]`)).toBeTruthy();
    expect(add?.disabled).toBe(true);
  });

  it('saves edits made together as one setBinding command (AFD-299)', async () => {
    const id = open('set-boot-variable');
    await answer(catalog);
    const configure = screen.getByRole('region', { name: 'Configure' });
    const select = within(configure).getByLabelText(/save_when/, {
      selector: 'select',
    }) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'always' } });
    fireEvent.click(within(await unfold('About')).getByRole('button', { name: 'backup_path' }));
    // AFD-299: saved a moment after the last change.
    await act(() => new Promise((r) => setTimeout(r, 800)));
    const sent = commands();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: 'setBinding',
      id,
      impl: {
        kind: 'module',
        ref: 'cisco.ios.ios_config',
        params: { save_when: 'always' },
        register: 'boot_result',
      },
      outputs: { backup_path: { type: 'string', from: 'impl.register.backup_path' } },
    });
  });

  it('Ask at launch on a parameter makes the flow input from the docs and the value, and wires it (AFD-443)', async () => {
    const id = open('set-boot-variable');
    await answer(catalog);
    const configure = screen.getByRole('region', { name: 'Configure' });
    const param = configure.querySelector('[data-param="save_when"]') as HTMLElement;
    fireEvent.click(within(param).getByRole('button', { name: 'Ask at launch…' }));
    const form = param.querySelector('[data-param-askform="save_when"]') as HTMLElement;
    // The name is the parameter's, the default the value it has now, the words the docs'.
    expect((within(form).getByLabelText('Input name') as HTMLInputElement).value).toBe('save_when');
    expect((within(form).getByLabelText(/^Default/) as HTMLInputElement).value).toBe('modified');
    const what = (within(form).getByLabelText('What it is for') as HTMLInputElement).value;
    expect(what.length).toBeGreaterThan(10);
    fireEvent.click(within(form).getByRole('button', { name: 'Ask at Launch' }));
    // The flow input at once.
    expect(commands()).toEqual([
      {
        kind: 'setContractField',
        target: 'flow',
        side: 'inputs',
        name: 'save_when',
        field: { type: 'string', default: 'modified', description: what },
      },
    ]);
    // The parameter reads it, shown as text (a select cannot show a template), and asks no more.
    expect(param.querySelector('select')).toBeNull();
    expect(param.querySelector('[data-ref="save_when"]')).toBeTruthy();
    expect(within(param).queryByRole('button', { name: 'Ask at launch…' })).toBeNull();
    await act(() => new Promise((r) => setTimeout(r, 800)));
    expect(commands()[1]).toMatchObject({
      kind: 'setBinding',
      id,
      impl: { params: { save_when: '{{ save_when }}' } },
      inputs: { save_when: { type: 'string', from: 'flow.save_when' } },
    });
  });

  it('Ask at launch reuses a flow input of that name and refuses a name the step reads elsewhere (AFD-443)', async () => {
    open('set-boot-variable');
    await answer(catalog);
    const configure = screen.getByRole('region', { name: 'Configure' });
    const param = configure.querySelector('[data-param="save_when"]') as HTMLElement;
    fireEvent.click(within(param).getByRole('button', { name: 'Ask at launch…' }));
    const form = param.querySelector('[data-param-askform="save_when"]') as HTMLElement;
    const name = within(form).getByLabelText('Input name') as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'target_image' } });
    // The flow asks for target_image already: nothing new to describe, no second flow input.
    expect(form.textContent).toContain('The flow already asks for target_image');
    expect(within(form).queryByLabelText(/^Default/)).toBeNull();
    fireEvent.click(within(form).getByRole('button', { name: 'Ask at Launch' }));
    expect(commands()).toEqual([]);
    expect(param.querySelector('[data-ref="target_image"]')).toBeTruthy();
  });

  it('a binding changed elsewhere is not written back with the old values (AFD-352)', async () => {
    const id = open('set-boot-variable');
    await answer(catalog);
    // A co-editor (or the file) changes a parameter and the title while the step is open here.
    const changed = (d: FlowDocument, params: Record<string, unknown>, title: string) => {
      const out = structuredClone(d);
      for (const { node } of buildModel(out).nodes.values())
        if (node.id === id && node.impl) {
          node.title = title;
          node.impl.params = { ...node.impl.params, ...params };
        }
      return out;
    };
    const theirs = changed(doc, { save_when: 'never' }, 'Set boot variable (renamed)');
    act(() => useUi.getState().setSnapshot({ ...snapshotOf(theirs), docVersion: 2 }));
    await act(() => new Promise((r) => setTimeout(r, 800)));
    expect(commands()).toEqual([]);
    // A change made here after it keeps theirs in every other parameter.
    const select = within(screen.getByRole('region', { name: 'Configure' })).getByLabelText(
      /save_when/,
      { selector: 'select' },
    ) as HTMLSelectElement;
    expect(select.value).toBe('never');
    act(() =>
      useUi
        .getState()
        .setSnapshot({ ...snapshotOf(changed(theirs, { lines: ['x'] }, 'x')), docVersion: 3 }),
    );
    fireEvent.change(select, { target: { value: 'always' } });
    await act(() => new Promise((r) => setTimeout(r, 800)));
    const sent = commands();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: 'setBinding',
      impl: { params: { save_when: 'always', lines: ['x'] } },
    });
  });

  it('browsing another kind with nothing chosen does not unbind the step (AFD-299)', async () => {
    open('set-boot-variable');
    await answer(catalog);
    fireEvent.click(
      await unfold('Change module').then((r) => within(r).getByRole('button', { name: 'Role' })),
    );
    await act(() => new Promise((r) => setTimeout(r, 800)));
    expect(commands()).toEqual([]);
  });

  // AFD-427: a collection's role is offered by its full name with where it is from, and a full
  // name the environment does not list is used as typed.
  it("lists a collection's roles by full name; a typed full name binds", async () => {
    open('set-boot-variable');
    await answer(catalog);
    fireEvent.click(
      await unfold('Change module').then((r) => within(r).getByRole('button', { name: 'Role' })),
    );
    const listed = [
      { name: 'backup', path: 'roles/backup', entry_points: {}, tasks: ['main'] },
      {
        name: 'acme.network.lab',
        path: '/usr/share/ansible/collections/ansible_collections/acme/network/roles/lab',
        entry_points: {},
        tasks: ['main'],
        collection: 'acme.network',
        version: '1.2.0',
      },
    ];
    await answer((r) => (r.op === 'roles' ? listed : catalog(r)));
    const roles = screen.getByRole('list', { name: 'Roles' });
    const lab = within(roles).getByRole('button', { name: /acme\.network\.lab/ });
    expect(lab.textContent).toContain('collection acme.network 1.2.0');
    expect(within(roles).getByRole('button', { name: /^backup/ }).textContent).toContain(
      'roles/backup',
    );
    // A listed name is picked from the list, not offered as typed.
    const field = screen.getByLabelText('Filter roles');
    fireEvent.change(field, { target: { value: 'acme.network.lab' } });
    expect(document.querySelector('[data-typed-role]')).toBeNull();
    fireEvent.change(field, { target: { value: 'acme.tools.report' } });
    expect(screen.getByRole('button', { name: 'Use acme.tools.report' })).toBeTruthy();
    fireEvent.keyDown(field, { key: 'Enter' });
    await act(() => new Promise((r) => setTimeout(r, 800)));
    expect(commands()[0]).toMatchObject({
      kind: 'setBinding',
      impl: { kind: 'role', ref: 'acme.tools.report' },
    });
  });

  // AFD-432: a role with no argument spec says its defaults, which are what can be passed to it.
  it('a role without an argument spec shows its defaults and what its vars set', async () => {
    open('set-boot-variable');
    await answer(catalog);
    fireEvent.click(
      await unfold('Change module').then((r) => within(r).getByRole('button', { name: 'Role' })),
    );
    const worker = {
      name: 'worker',
      path: 'roles/worker',
      entry_points: {},
      tasks: ['main'],
      defaults: {
        worker_image: {
          type: 'str',
          description: 'The image the worker runs.',
          default: 'registry.example.com/afs:1.4',
        },
        worker_slots: { type: 'int', description: '', default: 4 },
      },
      vars: ['worker_unit'],
    };
    await answer((r) => (r.op === 'roles' ? [worker] : catalog(r)));
    fireEvent.click(
      within(screen.getByRole('list', { name: 'Roles' })).getByRole('button', { name: /^worker/ }),
    );
    await answer((r) => (r.op === 'roles' ? [worker] : catalog(r)));
    const doc = document.querySelector('[data-doc="worker"]') as HTMLElement;
    expect(doc.querySelector('[data-role-defaults]')).toBeTruthy();
    expect(within(doc).getByText('worker_image')).toBeTruthy();
    expect(within(doc).getByText('The image the worker runs.')).toBeTruthy();
    expect(doc.querySelector('[data-role-vars]')?.textContent).toContain('worker_unit');
  });

  // AFD-458: the fields a script declares are offered; one press makes a field an input of the
  // step and, for an argument, a part of the command line that reads it.
  it('offers the fields found in a script and adds one as an input with its argument', async () => {
    open('post-checks');
    await answer(catalog);
    fireEvent.click(screen.getByRole('button', { name: 'Script' }));
    fireEvent.change(screen.getByLabelText('Script path in the repository'), {
      target: { value: 'scripts/check_bgp.py' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Use Script' }));
    await answer((r) =>
      r.op === 'script'
        ? {
            path: r.path,
            text: [
              'import argparse, json, os',
              'p = argparse.ArgumentParser()',
              'p.add_argument("--site", required=True, help="Site the report is for")',
              'data = json.loads(os.environ["AFD_INPUT"])',
              'print(data.get("vrf"))',
            ].join('\n'),
          }
        : catalog(r),
    );
    const takes = document.querySelector('[data-script-takes]') as HTMLElement;
    expect(takes.querySelector('[data-script-runs]')?.getAttribute('data-script-runs')).toBe(
      'targets',
    );
    expect(takes.querySelector('[data-script-field="site"]')?.textContent).toContain('--site');
    fireEvent.click(within(takes).getByRole('button', { name: 'Add site as an input' }));
    // Added: no button for it any more, the other field still offers one.
    expect(takes.querySelector('[data-add-field="site"]')).toBeNull();
    expect(takes.querySelector('[data-add-field="vrf"]')).toBeTruthy();
    await act(() => new Promise((r) => setTimeout(r, 800)));
    const sent = commands()
      .filter((c) => c.kind === 'setBinding')
      .at(-1);
    expect(sent).toMatchObject({
      kind: 'setBinding',
      impl: { kind: 'script', params: { args: '--site={{ site | string | quote }}' } },
      inputs: {
        site: { type: 'string', required: true, description: 'Site the report is for' },
      },
    });
  });

  it('says so when a script declares nothing or cannot be read', async () => {
    open('post-checks');
    await answer(catalog);
    fireEvent.click(screen.getByRole('button', { name: 'Script' }));
    const use = (path: string) => {
      fireEvent.change(screen.getByLabelText('Script path in the repository'), {
        target: { value: path },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Use Script' }));
    };
    use('scripts/hello.py');
    await answer((r) =>
      r.op === 'script' ? { path: r.path, text: 'print("hello")\n' } : catalog(r),
    );
    expect(document.querySelector('[data-script-nofields]')).toBeTruthy();
    // A file the host cannot read: nothing to offer, said as that.
    use('scripts/gone.py');
    await answer((r) => (r.op === 'script' ? null : catalog(r)));
    expect(document.querySelector('[data-script-unread]')).toBeTruthy();
  });

  // AFD-416: a script path the flow cannot run is refused at the field, and one the host refuses
  // is not left staged as if bound: the path field shows again.
  it('a script path that cannot run stays in the field; a refused one is not staged', async () => {
    open('post-checks');
    await answer(catalog);
    fireEvent.click(screen.getByRole('button', { name: 'Script' }));
    const field = () => screen.getByLabelText('Script path in the repository') as HTMLInputElement;
    fireEvent.change(field(), { target: { value: '/etc/hostname' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use Script' }));
    expect(screen.getByRole('alert').textContent).toBe(
      'A script path is relative to the repository root, not absolute',
    );
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(screen.queryByRole('region', { name: 'Configure' })).toBeNull();
    await act(() => new Promise((r) => setTimeout(r, 800)));
    expect(commands()).toEqual([]);
    // A path the field takes, which the host then refuses (here: whatever its reason).
    fireEvent.change(field(), { target: { value: 'scripts/check.sh' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use Script' }));
    expect(screen.getByRole('region', { name: 'Configure' })).toBeTruthy();
    await act(() => new Promise((r) => setTimeout(r, 800)));
    const sent = posted.find((m) => (m as { type: string }).type === 'command') as {
      reqId: number;
    };
    expect(commands()[0]).toMatchObject({ kind: 'setBinding', impl: { kind: 'script' } });
    host({ type: 'ack', reqId: sent.reqId, ok: false, error: 'refused' });
    await act(async () => {});
    expect(screen.queryByRole('region', { name: 'Configure' })).toBeNull();
    expect(field()).toBeTruthy();
    expect(commands()).toHaveLength(1);
  });

  it('finds a module from the intent and binds an unbound node, with @ adding a flow input', async () => {
    const id = open('post-checks');
    await answer(catalog);
    // The intent or title is the first query; results come from the catalog.
    const search = posted.find(
      (m) => (m as { request?: CatalogRequest }).request?.op === 'search',
    ) as {
      request: { query: string };
    };
    expect(search.request.query.length).toBeGreaterThan(0);
    // AFD-80: unbound, the tab is Find alone.
    expect(screen.queryByRole('region', { name: 'Configure' })).toBeNull();
    fireEvent.click(screen.getByText('cisco.ios.ios_command', { selector: '.afd-result-name' }));
    await answer(catalog);
    const configure = screen.getByRole('region', { name: 'Configure' });
    // Chosen, Configure comes first; Change Module stays open while nothing is saved.
    expect(document.querySelector('.afd-impl > section')?.getAttribute('aria-label')).toBe(
      'Configure',
    );
    expect(
      screen.getByRole('region', { name: 'Change module' }).querySelector('details')?.open,
    ).toBe(true);
    expect(within(configure).getByText('Required parameters missing: commands')).toBeTruthy();
    // @ on the first commands line offers the flow input target_image (not yet a node input).
    fireEvent.click(
      within(configure).getByRole('button', { name: /Insert an input into commands 1/ }),
    );
    fireEvent.mouseDown(within(configure).getByRole('option', { name: /flow.target_image/ }));
    expect(within(configure).getByText('Required parameters set')).toBeTruthy();
    // AFD-299: saved a moment after the last change.
    await act(() => new Promise((r) => setTimeout(r, 800)));
    expect(commands()[0]).toMatchObject({
      kind: 'setBinding',
      id,
      impl: {
        kind: 'module',
        ref: 'cisco.ios.ios_command',
        params: { commands: ['{{ target_image }}'] },
      },
      inputs: { target_image: { type: 'string', from: 'flow.target_image' } },
    });
  });

  it('groups Required and Optional; the picker adds a parameter by what it does (AFD-80)', async () => {
    open('set-boot-variable');
    await answer(catalog);
    const configure = screen.getByRole('region', { name: 'Configure' });
    const optional = configure.querySelector('[data-param-group="optional"]') as HTMLElement;
    expect(optional.querySelector('[data-param="save_when"]')).toBeTruthy();
    const box = within(configure).getByRole('combobox', { name: 'Add a parameter' });
    expect(box.getAttribute('aria-expanded')).toBe('false');
    fireEvent.change(box, { target: { value: 'backup' } });
    const list = within(configure).getByRole('listbox', { name: 'Parameters' });
    const first = within(list).getAllByRole('option')[0] as HTMLElement;
    expect(first.getAttribute('aria-selected')).toBe('true');
    expect(box.getAttribute('aria-activedescendant')).toBe(first.id);
    const name = first.dataset.paramOption as string;
    expect(name).toMatch(/backup/);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(optional.querySelector(`[data-param="${name}"]`)).toBeTruthy();
    expect(box.getAttribute('aria-expanded')).toBe('false');
    // Escape closes the list without adding anything.
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(within(configure).getByText(/No parameter matches/)).toBeTruthy();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(within(configure).queryByRole('listbox')).toBeNull();
    // AFD-296: an added parameter goes back to the picker.
    fireEvent.click(within(optional).getByRole('button', { name: `Remove ${name}` }));
    expect(optional.querySelector(`[data-param="${name}"]`)).toBeNull();
    fireEvent.change(box, { target: { value: name } });
    expect(
      within(configure)
        .getAllByRole('option')
        .some((o) => (o as HTMLElement).dataset.paramOption === name),
    ).toBe(true);
  });

  it('expanded, both folds are open side by side (AFD-80)', async () => {
    act(() => useUi.getState().setExpanded(true));
    open('set-boot-variable');
    await answer(catalog);
    for (const name of ['Change module', 'About'])
      expect(screen.getByRole('region', { name }).querySelector('details')?.open).toBe(true);
    act(() => useUi.getState().setExpanded(false));
  });
});

describe('a staged binding is never dropped without a word (AFD-80)', () => {
  beforeEach(() => {
    useUi.setState({ pendingBinding: nodeOf('set-boot-variable').id, panelCollapsed: false });
  });
  afterEach(() =>
    useUi.setState({ pendingBinding: null, leave: null, lens: null, lensTab: false }),
  );

  it('hiding the side panel asks first, and hides it once the user chooses', () => {
    act(() => useUi.getState().setPanelCollapsed(true));
    expect(useUi.getState().panelCollapsed).toBe(false);
    expect(useUi.getState().leave).toEqual({ kind: 'collapse' });
    act(() => useUi.getState().resolveLeave('go'));
    expect(useUi.getState().panelCollapsed).toBe(true);
    useUi.setState({ panelCollapsed: false });
  });

  it('the lens tab asks first; turning a lens on keeps the Details', () => {
    act(() => useUi.getState().setLens('access'));
    expect(useUi.getState().lens).toBe('access');
    expect(useUi.getState().lensTab).toBe(false);
    act(() => useUi.getState().showLensTab(true));
    expect(useUi.getState().leave).toEqual({ kind: 'lensTab' });
    act(() => useUi.getState().resolveLeave('stay'));
    expect(useUi.getState().lensTab).toBe(false);
    act(() => useUi.getState().showLensTab(true));
    act(() => useUi.getState().resolveLeave('go'));
    expect(useUi.getState().lensTab).toBe(true);
  });
});

describe('Details: Execution (AFD-26)', () => {
  function openExecution(key: string) {
    const id = nodeOf(key).id;
    act(() => useUi.getState().openDetails(id, 'execution'));
    render(<Details id={id} />);
    return id;
  }

  it('edits task keywords as YAML and refuses what the flow models itself', () => {
    const id = openExecution('set-boot-variable');
    const box = screen.getByLabelText(/Other keywords/) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'tags: [x]' } });
    fireEvent.blur(box);
    expect(
      screen.getByText(/^Not saved: tags is modelled by the flow: use settings.tags/),
    ).toBeTruthy();
    expect(commands()).toEqual([]);
    fireEvent.change(box, {
      target: { value: 'when: ansible_network_os == "ios"\nrun_once: true' },
    });
    fireEvent.blur(box);
    expect(commands()).toEqual([
      {
        kind: 'updateNode',
        id,
        patch: { keywords: { when: 'ansible_network_os == "ios"', run_once: true } },
      },
    ]);
  });

  it('shows task keywords disabled, with why, for a playbook binding or an unbound node (AFD-44)', () => {
    const bound = doc.nodes.find((n) => n.impl?.kind === 'playbook');
    if (bound) {
      openExecution(bound.key);
      // Said in both keyword folds.
      expect(screen.getAllByText(/takes no task keywords/)).toHaveLength(2);
      cleanup();
    }
    const unbound = [...buildModel(doc).nodes.values()].find(
      (n) => n.node.type === 'task' && !n.node.impl,
    )?.node;
    expect(unbound).toBeTruthy();
    openExecution(unbound?.key as string);
    const box = screen.getByLabelText('Other keywords') as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);
    expect(box.getAttribute('aria-describedby')).toBeTruthy();
    expect(screen.getAllByText(/Bind a module or role first/)).toHaveLength(2);
    expect(screen.queryByRole('textbox', { name: /^Run when/ })).toBeNull();
    // Grouped as an operator reads a play.
    expect(
      [...document.querySelectorAll('[data-setting-group]')].map((g) =>
        g.getAttribute('data-setting-group'),
      ),
    ).toEqual(['Targeting', 'Privilege', 'Timing', 'Tags']);
  });
});

describe('Details: Execution per node kind (AFD-71)', () => {
  it('a decision shows only what its play uses, no task keywords, and flags a set field it ignores', () => {
    const decision = nodeOf('upgrade-needed');
    const withRetries = {
      ...doc,
      nodes: doc.nodes.map((n) =>
        n.id === decision.id ? { ...n, settings: { ...n.settings, retries: 3 } } : n,
      ),
    };
    act(() => useUi.getState().setSnapshot({ ...snapshotOf(withRetries), docVersion: 2 }));
    act(() => useUi.getState().openDetails(decision.id, 'execution'));
    render(<Details id={decision.id} />);
    expect(
      [...document.querySelectorAll('[data-setting-group]')].map((g) =>
        g.getAttribute('data-setting-group'),
      ),
    ).toEqual(['Targeting', 'Privilege', 'Timing', 'Tags']);
    expect(screen.getByLabelText(/^Serial/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Max fail percentage/)).toBeNull();
    expect(screen.queryByLabelText(/^Until/)).toBeNull();
    // Timing has only the retries set by hand, with how to fix it.
    expect(screen.getByLabelText(/^Retries/)).toBeTruthy();
    expect(screen.getByText('Not used on a decision node: clear it.')).toBeTruthy();
    expect(screen.queryByText(/Task keywords/)).toBeNull();
    // AFD-72: a group is a fold, open while something in it is set, and says how much.
    const fold = (group: string) =>
      document.querySelector(`[data-setting-group="${group}"] > details`) as HTMLDetailsElement;
    expect([fold('Timing').open, fold('Timing').querySelector('summary')?.textContent]).toEqual([
      true,
      // AFD-103 (round 3: R1): a fold says what it holds.
      'Timing: retries · 1 set',
    ]);
    expect([fold('Tags').open, fold('Tags').querySelector('summary')?.textContent]).toEqual([
      false,
      'Tags',
    ]);
  });

  it('an approval keeps its timeout, as the AWX approval timeout', () => {
    const approval = nodeOf('change-approval');
    act(() => useUi.getState().openDetails(approval.id, 'execution'));
    render(<Details id={approval.id} />);
    expect(screen.getByLabelText(/How long the approval waits/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Retries/)).toBeNull();
  });
});

describe('Details: a step selected before it arrives (AFD-71)', () => {
  it('fills in once the snapshot with the step comes, instead of staying blank', () => {
    // Quick Add selects the new step on the ack; the snapshot that has it can come after.
    const added: FlowNode = {
      id: '01JDGKS00000000000000000NW',
      key: 'check-ntp',
      type: 'task',
      title: 'Check NTP',
    };
    act(() => useUi.getState().openDetails(added.id, 'general'));
    render(<Details id={added.id} />);
    expect(screen.queryByRole('heading', { name: 'Check NTP' })).toBeNull();
    act(() =>
      useUi
        .getState()
        .setSnapshot({ ...snapshotOf({ ...doc, nodes: [...doc.nodes, added] }), docVersion: 2 }),
    );
    expect(screen.getByRole('heading', { name: 'Check NTP' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Step' })).toBeTruthy();
  });
});

// AFD-103 (round 3: R1-R4): the Execution tab says what it holds and how its fields combine.
describe('Details: Execution explains itself (AFD-103)', () => {
  const KEY = 'set-boot-variable';
  function withSettings(
    settings: FlowNode['settings'],
    tweak?: (copy: FlowDocument, node: FlowNode) => void,
  ) {
    const copy = JSON.parse(JSON.stringify(doc)) as FlowDocument;
    const walk = (nodes: FlowNode[] = []) => {
      for (const n of nodes) {
        if (n.key === KEY) {
          n.settings = settings;
          tweak?.(copy, n);
        }
        walk(n.subflow?.nodes);
      }
    };
    walk(copy.nodes);
    act(() => useUi.getState().setSnapshot({ ...snapshotOf(copy), docVersion: 2 }));
  }
  async function openExecution() {
    const id = nodeOf(KEY).id;
    act(() => useUi.getState().openDetails(id, 'execution'));
    render(<Details id={id} />);
    await answer(catalog);
    return id;
  }
  const fold = (group: string) =>
    document.querySelector(`[data-setting-group="${group}"] > details`) as HTMLDetailsElement;

  it('names what each fold holds; Timing opens on a module step and can be closed', async () => {
    await openExecution();
    expect(fold('Timing').querySelector('summary')?.textContent).toBe(
      'Timing: timeout, retries, until, delay',
    );
    expect(fold('Targeting').querySelector('summary')?.textContent).toBe(
      'Targeting: serial, max fail percentage, max fail per batch, inventory target, target may be empty, delegate to, run once',
    );
    expect([fold('Timing').open, fold('Targeting').open]).toEqual([true, false]);
    const keywords = document.querySelector('[data-keywords] > details') as HTMLDetailsElement;
    expect(keywords.querySelector('summary')?.textContent).toBe(
      'Other keywords: throttle, async, connection…',
    );
    // Open by default, not held open: the person can close it.
    act(() => {
      fold('Timing').open = false;
      fireEvent(fold('Timing'), new Event('toggle'));
    });
    expect(fold('Timing').open).toBe(false);
  });

  it('says how the Timing fields combine and offers the result fields to Until', async () => {
    withSettings({
      retries: 10,
      delay: 15,
      until: "'x' in set_boot_variable_result.updates",
      timeout: '15s',
    });
    await openExecution();
    expect(document.querySelector('[data-timing-text]')?.textContent).toBe(
      "Tries up to 11 times (once, then 10 retries), 15 s apart, until 'x' in set_boot_variable_result.updates; each try at most 15s, and a try that runs over ends the step; the step takes at most 5 min 15 s in all.",
    );
    // AFD-227: Until is an expression field; the result's fields come after `boot_result.`.
    const until = screen.getByRole('textbox', { name: /^Until/ });
    expect(until.textContent).toBe("'x' in set_boot_variable_result.updates");
    typeInto(until, 'boot_result.');
    const fields = screen.getByRole('listbox', { name: 'Members' });
    expect(
      within(fields)
        .getAllByRole('option')
        .map((o) => o.querySelector('.afd-jinja-label')?.textContent),
    ).toEqual(['commands', 'updates', 'backup_path']);
    fireEvent.keyDown(until, { key: 'Escape' });
    // A timeout the generated code cannot read is refused in the field.
    const timeout = screen.getByRole('textbox', { name: /^Timeout/ });
    timeout.textContent = '15 sec';
    fireEvent.input(timeout);
    expect(screen.getByText('A duration: 30s, 15m, 1h30m, or an input with @')).toBeTruthy();
  });

  // AFD-452: when, loop, changed_when, failed_when and ignore_errors are fields; they stay in
  // impl.keywords, beside what the YAML box holds.
  describe('When and loop (AFD-452)', () => {
    const withKeywords = (keywords: Record<string, unknown>) =>
      withSettings({}, (_copy, n) => {
        if (n.impl) n.impl.keywords = keywords;
      });
    const whenFold = () =>
      document.querySelector('[data-when-loop] > details') as HTMLDetailsElement;

    it('is the first fold, closed until one is set, and edits each keyword in place', async () => {
      const id = await openExecution();
      const sections = [...document.querySelectorAll('[data-section="execution"] > div > section')];
      expect(sections[0]?.hasAttribute('data-when-loop')).toBe(true);
      expect(whenFold().querySelector('summary')?.textContent).toBe('When and loop');
      whenFold().open = true;
      const when = screen.getByRole('textbox', { name: /^Run when/ });
      typeInto(when, 'ansible_network_os == "ios"');
      fireEvent.blur(when);
      expect(commands()).toEqual([
        { kind: 'updateNode', id, patch: { keywords: { when: 'ansible_network_os == "ios"' } } },
      ]);
    });

    it('AFD-456: loop variable and label are fields under the loop; other loop_control stays YAML', async () => {
      withKeywords({ loop: '{{ interfaces }}', throttle: 1 });
      const id = await openExecution();
      const more = () =>
        [...whenFold().querySelectorAll('details')].find((d) =>
          d.querySelector('summary')?.textContent?.startsWith('More: loop variable'),
        ) as HTMLDetailsElement;
      expect(more().open).toBe(false);
      more().open = true;
      const name = screen.getByRole('textbox', { name: /^Loop variable/ });
      fireEvent.change(name, { target: { value: 'port' } });
      fireEvent.blur(name);
      expect(commands()).toEqual([
        {
          kind: 'updateNode',
          id,
          patch: {
            keywords: { loop: '{{ interfaces }}', throttle: 1, loop_control: { loop_var: 'port' } },
          },
        },
      ]);
      cleanup();
      posted.length = 0;

      // Set: the fold is open and counts them, the YAML box does not repeat them, emptying both
      // removes the keyword.
      withKeywords({ loop: '{{ interfaces }}', loop_control: { label: '{{ item.name }}' } });
      await openExecution();
      expect(more().open).toBe(true);
      expect(more().querySelector('summary')?.textContent).toBe(
        'More: loop variable and label · 1 set',
      );
      expect((screen.getByLabelText(/Other keywords/) as HTMLTextAreaElement).value).toBe('');
      const label = screen.getByRole('textbox', { name: /^Label/ }) as HTMLInputElement;
      expect(label.value).toBe('{{ item.name }}');
      fireEvent.change(label, { target: { value: '' } });
      fireEvent.blur(label);
      expect(commands().map((c) => (c as { patch: unknown }).patch)).toEqual([
        { keywords: { loop: '{{ interfaces }}' } },
      ]);
      cleanup();

      // A part with no field keeps the whole map in the YAML box, and the fold says where.
      withKeywords({ loop: '{{ interfaces }}', loop_control: { loop_var: 'port', pause: 2 } });
      await openExecution();
      expect(more().querySelector('[data-keyword-elsewhere="loop_control"]')).toBeTruthy();
      expect(screen.queryByRole('textbox', { name: /^Loop variable/ })).toBeNull();
      expect((screen.getByLabelText(/Other keywords/) as HTMLTextAreaElement).value).toContain(
        'pause: 2',
      );
    });

    it('AFD-456: a step without a loop has no loop variable to set', async () => {
      withKeywords({ when: 'x is defined' });
      await openExecution();
      expect(whenFold().textContent).not.toContain('More: loop variable');
    });

    it('keeps the other keywords and their order; an emptied field removes its keyword', async () => {
      withKeywords({
        throttle: 1,
        when: 'x is defined',
        loop: '{{ images }}',
        connection: 'local',
      });
      await openExecution();
      expect(whenFold().open).toBe(true);
      expect(whenFold().querySelector('summary')?.textContent).toBe('When and loop · 2 set');
      // The YAML box holds only what has no field.
      const box = screen.getByLabelText(/Other keywords/) as HTMLTextAreaElement;
      expect(box.value).toBe('throttle: 1\nconnection: local');
      const loop = screen.getByRole('textbox', { name: /^Repeat for each/ }) as HTMLInputElement;
      expect(loop.value).toBe('{{ images }}');
      fireEvent.change(loop, { target: { value: '' } });
      fireEvent.blur(loop);
      const changed = screen.getByRole('textbox', { name: /^Changed when/ });
      typeInto(changed, 'false');
      fireEvent.blur(changed);
      fireEvent.change(screen.getByLabelText('On failure'), { target: { value: 'on' } });
      expect(commands().map((c) => (c as { patch: unknown }).patch)).toEqual([
        { keywords: { throttle: 1, when: 'x is defined', connection: 'local' } },
        {
          keywords: {
            throttle: 1,
            when: 'x is defined',
            loop: '{{ images }}',
            connection: 'local',
            changed_when: false,
          },
        },
        {
          keywords: {
            throttle: 1,
            when: 'x is defined',
            loop: '{{ images }}',
            connection: 'local',
            ignore_errors: true,
          },
        },
      ]);
    });

    it("the YAML box keeps the fields' keywords when it saves", async () => {
      withKeywords({ when: 'x is defined', throttle: 1 });
      const id = await openExecution();
      const box = screen.getByLabelText(/Other keywords/) as HTMLTextAreaElement;
      fireEvent.change(box, { target: { value: 'connection: local' } });
      fireEvent.blur(box);
      expect(commands()).toEqual([
        {
          kind: 'updateNode',
          id,
          patch: { keywords: { when: 'x is defined', connection: 'local' } },
        },
      ]);
    });

    it('a value a field cannot hold stays in the YAML box, and the field says so', async () => {
      withKeywords({ when: ['a is defined', 'b'], with_list: ['x', 'y'] });
      const id = await openExecution();
      expect(screen.queryByRole('textbox', { name: /^Run when/ })).toBeNull();
      expect(document.querySelector('[data-keyword-elsewhere="when"]')?.textContent).toMatch(
        /edit it under Other keywords/,
      );
      const box = screen.getByLabelText(/Other keywords/) as HTMLTextAreaElement;
      expect(box.value).toContain('with_list:');
      fireEvent.click(document.querySelector('[data-to-loop]') as HTMLElement);
      expect(commands()).toEqual([
        {
          kind: 'updateNode',
          id,
          patch: { keywords: { when: ['a is defined', 'b'], loop: ['x', 'y'] } },
        },
      ]);
    });

    it('braces are refused where Ansible reads an expression', async () => {
      await openExecution();
      whenFold().open = true;
      const when = screen.getByRole('textbox', { name: /^Run when/ });
      typeInto(when, '{{ x }}');
      expect(screen.getByText(/No braces here/)).toBeTruthy();
      fireEvent.blur(when);
      expect(commands()).toEqual([]);
    });

    it('in Code mode these fields edit; ports and failure handling only read', async () => {
      act(() => useUi.getState().setMode('code'));
      const id = await openExecution();
      expect((document.querySelector('[data-graph-part]') as HTMLFieldSetElement).disabled).toBe(
        true,
      );
      expect(
        document.querySelector('[data-when-loop]')?.closest('fieldset:disabled') ?? null,
      ).toBeNull();
      whenFold().open = true;
      fireEvent.change(screen.getByLabelText('On failure'), { target: { value: 'on' } });
      expect(commands()).toEqual([
        { kind: 'updateNode', id, patch: { keywords: { ignore_errors: true } } },
      ]);
      act(() => useUi.getState().setMode('design'));
    });
  });

  // AFD-454: what reverses a step could only be written in the YAML.
  describe('Undo: what reverses this step (AFD-454)', () => {
    const undo = {
      kind: 'module' as const,
      ref: 'cisco.ios.ios_config',
      params: { lines: ['no ntp'] },
    };
    const section = () => document.querySelector('[data-section="undo"]') as HTMLElement;

    it('a step without one offers Set Undo…, which opens the binding picker', async () => {
      withSettings({});
      await openExecution();
      const fold = section().querySelector('details') as HTMLDetailsElement;
      expect(fold.querySelector('summary')?.textContent).toBe('Undo: what reverses this step');
      expect(section().textContent).toContain('Nothing runs it by itself.');
      fireEvent.click(within(section()).getByRole('button', { name: 'Set Undo…' }));
      const editor = section().querySelector('[data-undo-editor]') as HTMLElement;
      // Nothing chosen yet: the picker's search, and nothing to save.
      expect(editor.querySelector('.afd-impl-find')).toBeTruthy();
      expect(
        (within(editor).getByRole('button', { name: 'Save Undo' }) as HTMLButtonElement).disabled,
      ).toBe(true);
      fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }));
      expect(section().querySelector('[data-undo-editor]')).toBeNull();
      expect(commands()).toEqual([]);
    });

    it('one that is set is named in the summary; Change… saves it as the undo, Remove clears it', async () => {
      withSettings({}, (_copy, n) => {
        n.undo = undo;
      });
      const id = await openExecution();
      const fold = section().querySelector('details') as HTMLDetailsElement;
      expect(fold.open).toBe(true);
      expect(fold.querySelector('summary')?.textContent).toBe(
        'Undo: what reverses this step · module: cisco.ios.ios_config',
      );
      expect(section().querySelector('[data-undo]')?.textContent).toContain('1 parameter');
      fireEvent.click(within(section()).getByRole('button', { name: 'Change…' }));
      const editor = section().querySelector('[data-undo-editor]') as HTMLElement;
      fireEvent.click(within(editor).getByRole('button', { name: 'Save Undo' }));
      // The undo, not the step's binding; and no result registered for it by default.
      expect(commands()).toEqual([{ kind: 'updateNode', id, patch: { undo } }]);
      posted.length = 0;
      fireEvent.click(within(editor).getByRole('button', { name: 'Cancel' }));
      fireEvent.click(within(section()).getByRole('button', { name: 'Remove' }));
      expect(commands()).toEqual([{ kind: 'updateNode', id, patch: { undo: null } }]);
    });
  });

  // AFD-453: more keywords as fields, in the fold that asks their question.
  describe('keyword fields in their folds (AFD-453)', () => {
    const withKeywords = (keywords: Record<string, unknown>, settings: FlowNode['settings'] = {}) =>
      withSettings(settings, (_copy, n) => {
        if (n.impl) n.impl.keywords = keywords;
      });
    const patches = () => commands().map((c) => (c as { patch: unknown }).patch);
    const field = (name: string) =>
      document.querySelector(`[data-keyword-field="${name}"]`) as HTMLElement;

    it('Targeting and Privilege hold theirs, open when set, and count them', async () => {
      withKeywords({ delegate_to: 'localhost', no_log: true, throttle: 2 });
      await openExecution();
      expect(fold('Targeting').open).toBe(true);
      expect(fold('Targeting').querySelector('summary')?.textContent).toMatch(/ · 1 set$/);
      expect(fold('Privilege').querySelector('summary')?.textContent).toMatch(
        /become method, hide output · 1 set$/,
      );
      const box = screen.getByLabelText(/Other keywords/) as HTMLTextAreaElement;
      expect(box.value).toBe('throttle: 2');
      fireEvent.click(within(field('run_once')).getByRole('checkbox'));
      fireEvent.click(within(field('no_log')).getByRole('checkbox'));
      const delegate = screen.getByRole('textbox', { name: /^Delegate to/ }) as HTMLInputElement;
      expect(delegate.value).toBe('localhost');
      fireEvent.change(delegate, { target: { value: '' } });
      fireEvent.blur(delegate);
      expect(patches()).toEqual([
        { keywords: { delegate_to: 'localhost', no_log: true, throttle: 2, run_once: true } },
        { keywords: { delegate_to: 'localhost', throttle: 2 } },
        { keywords: { no_log: true, throttle: 2 } },
      ]);
    });

    it('Check and diff say what unset, true and false mean', async () => {
      withKeywords({ check_mode: false });
      await openExecution();
      const check = screen.getByLabelText('In a check run') as HTMLSelectElement;
      expect(check.value).toBe('no');
      expect(check.selectedOptions[0]?.textContent).toMatch(/it changes hosts/);
      fireEvent.change(check, { target: { value: '' } });
      fireEvent.change(screen.getByLabelText('Show what changed'), { target: { value: 'yes' } });
      expect(patches()).toEqual([
        { keywords: null },
        { keywords: { check_mode: false, diff: true } },
      ]);
    });

    it('variables and environment are rows: change, remove, add; a name twice is not added', async () => {
      withKeywords({ environment: { HTTPS_PROXY: 'http://proxy.example.com:3128', NO_COLOR: 1 } });
      await openExecution();
      const env = field('environment');
      const proxy = within(env).getByRole('textbox', { name: 'HTTPS_PROXY' }) as HTMLInputElement;
      fireEvent.change(proxy, { target: { value: 'http://192.0.2.10:3128' } });
      fireEvent.blur(proxy);
      fireEvent.click(within(env).getByRole('button', { name: 'Remove NO_COLOR' }));
      const add = within(env).getByRole('button', { name: 'Add' }) as HTMLButtonElement;
      fireEvent.change(within(env).getByLabelText('Name'), { target: { value: 'NO_COLOR' } });
      expect(add.disabled).toBe(true);
      fireEvent.change(within(env).getByLabelText('Name'), { target: { value: 'LANG' } });
      fireEvent.change(within(env).getByLabelText('Value'), { target: { value: 'C' } });
      fireEvent.click(add);
      const vars = field('vars');
      fireEvent.change(within(vars).getByLabelText('Name'), {
        target: { value: 'ansible_command_timeout' },
      });
      fireEvent.change(within(vars).getByLabelText('Value'), { target: { value: '120' } });
      fireEvent.click(within(vars).getByRole('button', { name: 'Add' }));
      const before = { HTTPS_PROXY: 'http://proxy.example.com:3128', NO_COLOR: 1 };
      expect(patches()).toEqual([
        { keywords: { environment: { ...before, HTTPS_PROXY: 'http://192.0.2.10:3128' } } },
        { keywords: { environment: { HTTPS_PROXY: 'http://proxy.example.com:3128' } } },
        { keywords: { environment: { ...before, LANG: 'C' } } },
        { keywords: { environment: before, vars: { ansible_command_timeout: '120' } } },
      ]);
    });

    it('a value the rows cannot hold stays in the YAML box, and the rows say so', async () => {
      withKeywords({ environment: '{{ proxy_env }}', vars: { ports: [80, 443] } });
      await openExecution();
      expect(document.querySelector('[data-keyword-elsewhere="environment"]')).toBeTruthy();
      expect(document.querySelector('[data-keyword-elsewhere="vars"]')).toBeTruthy();
      const box = screen.getByLabelText(/Other keywords/) as HTMLTextAreaElement;
      expect(box.value).toContain('environment:');
      expect(box.value).toContain('vars:');
    });

    it('become_user written as a keyword moves to its field', async () => {
      // Format 2 has the Become user setting to move it to.
      withSettings({ become: true }, (copy, n) => {
        copy.schema_version = 2;
        if (n.impl) n.impl.keywords = { become_user: 'netops', no_log: true };
      });
      const id = await openExecution();
      const note = document.querySelector('[data-become-user-keyword]') as HTMLElement;
      fireEvent.click(within(note).getByRole('button', { name: 'Move to Become user' }));
      expect(commands()).toEqual([
        {
          kind: 'updateNode',
          id,
          patch: { settings: { become_user: 'netops' }, keywords: { no_log: true } },
        },
      ]);
    });
  });

  // AFD-111 (round 4: Q2): `10s` was refused with "A whole number"; Timeout beside it takes `30s`.
  it('takes Delay as a duration, saved as seconds', async () => {
    withSettings({ retries: 10, delay: 15 });
    const id = await openExecution();
    const delay = screen.getByRole('textbox', { name: /^Delay/ });
    expect(delay.textContent).toBe('15s');
    delay.textContent = '1m';
    fireEvent.input(delay);
    fireEvent.blur(delay);
    expect(commands()).toEqual([{ kind: 'updateNode', id, patch: { settings: { delay: 60 } } }]);
  });

  // AFD-112 (round 4: Q4): the participant asked to let the operator set a drain wait wrote it
  // into the flow's goal; the Timing fields took only numbers.
  const boot = (copy: FlowDocument) => {
    copy.flow.inputs = { ...copy.flow.inputs, boot_tries: { type: 'integer', default: 4 } };
  };

  it('a Timing field takes a flow input with @: the setting and the step input, one edit', async () => {
    withSettings({ retries: 3 }, boot);
    const id = await openExecution();
    const retries = screen.getByRole('textbox', { name: /^Retries/ });
    retries.textContent = '';
    fireEvent.input(retries);
    const at = screen.getByRole('button', { name: /^Insert an input into Retries/ });
    fireEvent.mouseDown(at);
    fireEvent.click(at);
    // Inputs that can hold a number (strings too): the step's, the flow's and an upstream output;
    // no step's whole result (a dict), and not the host list.
    expect(
      within(screen.getByRole('listbox'))
        .getAllByRole('option')
        .map((o) => o.querySelector('.afd-ref-chip')?.textContent),
    ).toEqual(['target_image', 'site', 'target_version', 'boot_tries', 'backup_ref']);
    fireEvent.mouseDown(screen.getByRole('option', { name: /boot_tries/ }));
    fireEvent.blur(retries);
    expect(commands()).toEqual([
      {
        kind: 'updateNode',
        id,
        patch: {
          settings: { retries: '{{ boot_tries }}' },
          inputs: { boot_tries: { type: 'integer', from: 'flow.boot_tries' } },
        },
      },
    ]);
  });

  it('a Timing field asked at run time reads with its default and says where it comes from', async () => {
    withSettings(
      { retries: '{{ boot_tries }}', until: "'x' in boot_result.updates" },
      (copy, n) => {
        boot(copy);
        n.inputs = { ...n.inputs, boot_tries: { type: 'integer', from: 'flow.boot_tries' } };
      },
    );
    await openExecution();
    expect(document.querySelector('[data-timing-text]')?.textContent).toBe(
      "Tries up to boot_tries + 1 times (5 with its default 4), 5 s apart, until 'x' in boot_result.updates.",
    );
    expect(document.querySelector('[data-timing-asked="retries"]')?.textContent).toBe(
      'Asked at run time: the flow input boot_tries, default 4.',
    );
    const retries = screen.getByRole('textbox', { name: /^Retries/ });
    expect(retries.querySelector('[data-ref]')?.textContent).toBe('boot_tries');
    expect(document.querySelector('[data-timing-ask="retries"]')).toBeNull();
  });

  it('Ask at Run Time makes the flow input from the field: one askAtRunTime', async () => {
    withSettings({ retries: 10, delay: 15 });
    const id = await openExecution();
    fireEvent.click(document.querySelector('[data-timing-ask="delay"]') as HTMLElement);
    const form = document.querySelector('[data-timing-askform="delay"]') as HTMLElement;
    const name = within(form).getByLabelText('Input name') as HTMLInputElement;
    expect(name.value).toBe('set_boot_variable_delay');
    fireEvent.change(name, { target: { value: 'boot_delay' } });
    expect((within(form).getByLabelText(/^Default/) as HTMLInputElement).value).toBe('15');
    fireEvent.click(within(form).getByRole('button', { name: 'Ask at Run Time' }));
    expect(commands()).toEqual([
      {
        kind: 'askAtRunTime',
        id,
        setting: 'delay',
        name: 'boot_delay',
        description: `Seconds between the tries of ${nodeOf(KEY).title}`,
        default: 15,
      },
    ]);
    expect(document.querySelector('[data-timing-askform="delay"]')).toBeNull();
  });

  it('adds a common keyword in one click; the YAML box marks a wrong line and indents', async () => {
    const id = await openExecution();
    fireEvent.click(document.querySelector('[data-keyword-chip="delegate_facts"]') as HTMLElement);
    expect(commands()).toEqual([
      { kind: 'updateNode', id, patch: { keywords: { delegate_facts: true } } },
    ]);
    // A keyword that needs a value puts the caret where it goes.
    fireEvent.click(document.querySelector('[data-keyword-chip="throttle"]') as HTMLElement);
    const box = screen.getByLabelText(/Other keywords/) as HTMLTextAreaElement;
    // (No host here to echo the saved line back: the box keeps it and adds the new one.)
    expect([box.value, document.activeElement === box]).toEqual([
      'delegate_facts: true\nthrottle: 1',
      true,
    ]);
    // AFD-453: nor the ones with a field in another fold.
    expect(document.querySelector('[data-keyword-chip="no_log"]')).toBeNull();
    // AFD-452: the keywords with a field have no chip.
    expect(document.querySelector('[data-keyword-chip="when"]')).toBeNull();
    // Enter after `loop:` indents the list's first item.
    fireEvent.change(box, { target: { value: 'loop:' } });
    box.setSelectionRange(5, 5);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.value).toBe('loop:\n  ');
    // A wrong line is marked as the person types, before anything is saved.
    fireEvent.change(box, { target: { value: 'when: [x' } });
    await act(() => new Promise((r) => setTimeout(r, 350)));
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(document.querySelector('.afd-yaml-line.error')?.textContent?.trim()).toBe('when: [x');
  });
});

// AFD-106 (round 3: R7): the @ list offers an upstream step's result; picking it makes it an
// output there, so the input has a source (the participant typed the register name instead).
describe('the @ list offers upstream results (AFD-106)', () => {
  it('picking a result adds the input here and the output on the step that registers it', async () => {
    const copy = JSON.parse(JSON.stringify(doc)) as FlowDocument;
    const walk = (nodes: FlowNode[] = []) => {
      for (const n of nodes) {
        if (n.key === 'verify-version') n.impl = undefined;
        walk(n.subflow?.nodes);
      }
    };
    walk(copy.nodes);
    act(() => useUi.getState().setSnapshot({ ...snapshotOf(copy), docVersion: 3 }));
    open('verify-version');
    await answer(catalog);
    fireEvent.click(screen.getByText('cisco.ios.ios_command', { selector: '.afd-result-name' }));
    await answer(catalog);
    const configure = screen.getByRole('region', { name: 'Configure' });
    fireEvent.click(
      within(configure).getByRole('button', { name: /Insert an input into commands 1/ }),
    );
    const option = within(configure).getByRole('option', {
      name: /wait-for-ssh\.wait_for_ssh_result/,
    });
    expect(option.textContent).toMatch(/makes it an output there/);
    fireEvent.mouseDown(option);
    expect(commands()).toContainEqual({
      kind: 'setContractField',
      target: nodeOf('wait-for-ssh').id,
      side: 'outputs',
      name: 'wait_for_ssh_result',
      field: { type: 'dict', from: 'impl.register' },
    });
  });

  // AFD-108 (wave 10: Z1): the result's fields come from the upstream module's docs.
  it('then offers the fields of the result, and a field is one chip', async () => {
    const copy = JSON.parse(JSON.stringify(doc)) as FlowDocument;
    const walk = (nodes: FlowNode[] = []) => {
      for (const n of nodes) {
        if (n.key === 'verify-version') n.impl = undefined;
        walk(n.subflow?.nodes);
      }
    };
    walk(copy.nodes);
    const withReturns = (r: CatalogRequest): unknown =>
      r.op === 'doc' && r.fqcn === 'ansible.builtin.wait_for_connection'
        ? {
            fqcn: r.fqcn,
            returns: {
              elapsed: {
                type: 'float',
                description: 'The number of seconds that elapsed waiting for the connection.',
              },
            },
          }
        : catalog(r);
    act(() => useUi.getState().setSnapshot({ ...snapshotOf(copy), docVersion: 3 }));
    open('verify-version');
    await answer(withReturns);
    fireEvent.click(screen.getByText('cisco.ios.ios_command', { selector: '.afd-result-name' }));
    await answer(withReturns);
    const configure = screen.getByRole('region', { name: 'Configure' });
    fireEvent.click(
      within(configure).getByRole('button', { name: /Insert an input into commands 1/ }),
    );
    fireEvent.mouseDown(
      within(configure).getByRole('option', { name: /wait-for-ssh\.wait_for_ssh_result/ }),
    );
    const list = within(configure).getByRole('listbox', { name: 'Fields of wait_for_ssh_result' });
    fireEvent.mouseDown(
      within(list).getByRole('option', { name: /^wait_for_ssh_result\.elapsed / }),
    );
    expect(
      configure.querySelector('[data-param="commands"] [data-ref="wait_for_ssh_result.elapsed"]'),
    ).toBeTruthy();
    expect(configure.querySelector('[data-binding-preview]')?.textContent).toContain(
      '{{ wait_for_ssh_result.elapsed }}',
    );
  });
});

describe('Configure: set_fact (AFD-222)', () => {
  it('shows the facts, a list as YAML, and asks for no key_value', async () => {
    const copy = JSON.parse(JSON.stringify(doc)) as FlowDocument;
    const walk = (nodes: FlowNode[] = []) => {
      for (const n of nodes) {
        if (n.key === 'set-boot-variable')
          n.impl = {
            kind: 'module',
            ref: 'ansible.builtin.set_fact',
            params: { _ts: "{{ now(utc=true).strftime('%Y%m%d') }}", _dirs: ['a', 'b'] },
          };
        walk(n.subflow?.nodes);
      }
    };
    walk(copy.nodes);
    const setFact = (r: CatalogRequest): unknown =>
      r.op === 'doc' && /set_fact$/.test(r.fqcn)
        ? {
            fqcn: 'ansible.builtin.set_fact',
            name: 'set_fact',
            type: 'module',
            collection: 'ansible.builtin',
            collection_version: '2.19.14',
            short_description: 'Set host variable(s) and fact(s).',
            description: 'Sets facts.',
            options: {
              key_value: { type: 'str', required: true, description: 'The facts to set.' },
              cacheable: { type: 'bool', description: 'Whether facts go to the fact cache.' },
            },
          }
        : catalog(r);
    act(() => useUi.getState().setSnapshot({ ...snapshotOf(copy), docVersion: 4 }));
    open('set-boot-variable');
    await answer(setFact);
    const configure = screen.getByRole('region', { name: 'Configure' });
    expect(configure.querySelector('[data-param="key_value"]')).toBeNull();
    expect(within(configure).getByRole('group', { name: 'Facts' })).toBeTruthy();
    expect(
      configure.querySelector('[data-param="_ts"] [contenteditable="true"]')?.textContent,
    ).toBe("{{ now(utc=true).strftime('%Y%m%d') }}");
    // AFD-286: a short list is one line, in YAML's flow syntax.
    expect(
      configure.querySelector('[data-param="_dirs"] [contenteditable="true"]')?.textContent,
    ).toBe('[a, b]');
    expect(configure.textContent).toContain('Required parameters set');
  });

  it('a fact typed as [mc, python3] is a list; quoted, it is the text (AFD-286)', async () => {
    const copy = JSON.parse(JSON.stringify(doc)) as FlowDocument;
    const walk = (nodes: FlowNode[] = []) => {
      for (const n of nodes) {
        if (n.key === 'set-boot-variable')
          n.impl = {
            kind: 'module',
            ref: 'ansible.builtin.set_fact',
            params: { packages: '', label: '' },
          };
        walk(n.subflow?.nodes);
      }
    };
    walk(copy.nodes);
    const setFact = (r: CatalogRequest): unknown =>
      r.op === 'doc' && /set_fact$/.test(r.fqcn)
        ? {
            fqcn: 'ansible.builtin.set_fact',
            name: 'set_fact',
            type: 'module',
            collection: 'ansible.builtin',
            collection_version: '2.19.14',
            short_description: 'Set host variable(s) and fact(s).',
            description: 'Sets facts.',
            options: { key_value: { type: 'str', required: true, description: 'Facts.' } },
          }
        : catalog(r);
    act(() => useUi.getState().setSnapshot({ ...snapshotOf(copy), docVersion: 5 }));
    const id = open('set-boot-variable');
    await answer(setFact);
    const configure = screen.getByRole('region', { name: 'Configure' });
    const field = (name: string) =>
      configure.querySelector(`[data-param="${name}"] [contenteditable="true"]`) as HTMLElement;
    typeInto(field('packages'), '[mc, python3]');
    typeInto(field('label'), '"[not a list]"');
    // What was typed stays as typed.
    expect(field('packages').textContent).toBe('[mc, python3]');
    // AFD-299: saved a moment after the last change.
    await act(() => new Promise((r) => setTimeout(r, 800)));
    expect(commands()[0]).toMatchObject({
      kind: 'setBinding',
      id,
      impl: { params: { packages: ['mc', 'python3'], label: '[not a list]' } },
    });
  });
});

describe('Expression fields (AFD-227)', () => {
  it('a decision condition is coloured and completed as a bare expression, and saves on Enter', async () => {
    const id = nodeOf('upgrade-needed').id;
    act(() => useUi.getState().openDetails(id, 'general'));
    render(<Details id={id} />);
    await answer(catalog);
    const condition = screen.getByRole('textbox', { name: /^Condition/ });
    expect(condition.className).toContain('mono');
    expect(document.querySelector('[data-expr-field] [data-ref]')).toBeNull();
    typeInto(condition, "ansible_net_version is version(target_version, '<') and inv");
    const list = screen.getByRole('listbox', { name: 'Variables and functions' });
    expect(within(list).getAllByRole('option')[0]?.textContent).toContain('inventory_hostname');
    fireEvent.keyDown(condition, { key: 'Enter' });
    fireEvent.keyDown(condition, { key: 'Enter' });
    expect(commands().at(-1)).toMatchObject({
      kind: 'updateNode',
      id,
      patch: {
        condition: "ansible_net_version is version(target_version, '<') and inventory_hostname",
      },
    });
  });
});
