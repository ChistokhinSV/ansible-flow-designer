// AFD-530: a rename waits for the scenarios file. What a person types in the text editor meanwhile
// must stay, and the rename must land in the text as it is then: the edit was applied at the places
// it had in the old text, which damaged the YAML.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { planOnCurrent } from '../../../src/extension/session/planOnCurrent';

const vs = vi.hoisted(() => {
  interface Replace {
    uri: string;
    start: number;
    end: number;
    newText: string;
  }
  class Uri {
    readonly scheme = 'file';
    constructor(readonly path: string) {}
    get fsPath() {
      return this.path;
    }
    toString() {
      return `file://${this.path}`;
    }
    static joinPath(base: Uri, ...parts: string[]) {
      const at = base.path.split('/');
      for (const p of parts) p === '..' ? at.pop() : at.push(p);
      return new Uri(at.join('/'));
    }
  }
  class Range {
    constructor(
      readonly start: { offset: number },
      readonly end: { offset: number },
    ) {}
  }
  class WorkspaceEdit {
    readonly changes: Replace[] = [];
    replace(uri: Uri, range: Range, newText: string) {
      this.changes.push({
        uri: uri.toString(),
        start: range.start.offset,
        end: range.end.offset,
        newText,
      });
    }
  }
  class TextDocument {
    version = 1;
    isDirty = false;
    constructor(
      readonly uri: Uri,
      private text: string,
    ) {}
    getText() {
      return this.text;
    }
    positionAt(offset: number) {
      return { offset };
    }
    write(text: string) {
      this.text = text;
      this.version++;
    }
  }
  const documents: TextDocument[] = [];
  /** What happens while a file is looked up on disk. */
  const meanwhile: { run(): void } = { run() {} };
  const vscode = {
    Uri,
    Range,
    WorkspaceEdit,
    Diagnostic: class {},
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
    EventEmitter: class {
      event = () => ({ dispose() {} });
      fire() {}
      dispose() {}
    },
    window: { setStatusBarMessage() {}, showInformationMessage: async () => undefined },
    commands: { executeCommand: async () => undefined },
    workspace: {
      textDocuments: documents,
      getWorkspaceFolder: () => undefined,
      getConfiguration: () => ({ get: (_: string, d: unknown) => d, inspect: () => undefined }),
      fs: {
        stat: async () => {
          meanwhile.run();
          throw new Error('not there');
        },
      },
      applyEdit: async (edit: WorkspaceEdit) => {
        for (const d of documents) {
          let text = d.getText();
          for (const c of edit.changes
            .filter((c) => c.uri === d.uri.toString())
            .sort((a, b) => b.start - a.start))
            text = text.slice(0, c.start) + c.newText + text.slice(c.end);
          if (text !== d.getText()) d.write(text);
        }
        return true;
      },
    },
  };
  return { vscode, documents, meanwhile, Uri, TextDocument };
});
vi.mock('vscode', () => vs.vscode);
// The whole session is loaded, with what it imports: slow the first time on a busy PC.
vi.setConfig({ testTimeout: 60_000 });

const [START, BACKUP, DONE, W1, W2] = [
  '01MAC1V0MAYGE10KQXST8Z9451',
  '01MAC1V0MAYGE10KQXST8Z9452',
  '01MAC1V0MAYGE10KQXST8Z9453',
  '01MAC1V0MAYGE10KQXST8Z9454',
  '01MAC1V0MAYGE10KQXST8Z9455',
];
const FLOW = `schema_version: 2
flow:
  id: 01MAC1V0M9RX4KR9JZJGTM8QM1
  key: edge
  name: Edge
  version: 1
nodes:
- id: ${START}
  key: start
  type: start
  title: Start
- id: ${BACKUP}
  key: backup
  type: task
  title: Back up fw-01
- id: ${DONE}
  key: done
  type: end
  title: Done
  outcome: success
edges:
- id: ${W1}
  from: {node: ${START}, port: ok_hosts}
  to: {node: ${BACKUP}, port: in}
- id: ${W2}
  from: {node: ${BACKUP}, port: ok_hosts}
  to: {node: ${DONE}, port: in}
`;

describe('a change of the canvas while somebody types in the text', () => {
  beforeEach(() => {
    vs.documents.length = 0;
    vs.meanwhile.run = () => undefined;
  });

  async function session() {
    const { FlowSession } = await import('../../../src/extension/flowSession');
    const doc = new vs.TextDocument(new vs.Uri('/flows/edge.flow.yaml'), FLOW);
    vs.documents.push(doc);
    const deps = {
      newId: createIdFactory(),
      schema: () => [],
      diagnostics: { set() {}, delete() {} },
    };
    return { doc, session: new FlowSession(doc as never, deps as never) };
  }
  const rename = { kind: 'updateNode', id: BACKUP, patch: { key: 'save' } } as const;

  it('keeps what was typed, and renames in the text as it is then', async () => {
    const { doc, session: s } = await session();
    let typed = 0;
    vs.meanwhile.run = () => {
      if (!typed++) doc.write(doc.getText().replace('name: Edge\n', 'name: Edge firewalls\n'));
    };
    expect(await s.runCommand(rename)).toMatchObject({ ok: true });
    expect(typed).toBeGreaterThan(0);
    const { doc: flow } = parseFlow(doc.getText());
    expect(flow?.flow.name).toBe('Edge firewalls');
    expect(flow?.nodes.map((n) => n.key)).toEqual(['start', 'save', 'done']);
    expect(flow?.nodes[1]?.id).toBe(BACKUP);
  });

  it('refuses when the typing does not stop, and changes nothing', async () => {
    const { doc, session: s } = await session();
    vs.meanwhile.run = () => doc.write(doc.getText().replace('name: Edge', 'name: Edge.'));
    const out = await s.runCommand(rename);
    expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/text editor.*try it/) });
    expect(doc.getText().replace(/name: Edge\.+/, 'name: Edge')).toBe(FLOW);
  });
});

describe('planOnCurrent', () => {
  it('plans once when nothing changes, again when it does, and gives up at some time', async () => {
    let text = 'a';
    let plans = 0;
    const plan = (types: number) => async () => {
      const made = { text, n: ++plans };
      if (plans <= types) text += 'x';
      return made;
    };
    expect(await planOnCurrent(() => text, plan(0))).toEqual({ text: 'a', n: 1 });
    plans = 0;
    expect(await planOnCurrent(() => text, plan(2))).toEqual({ text: 'axx', n: 3 });
    plans = 0;
    expect(await planOnCurrent(() => text, plan(99))).toBeUndefined();
  });
});
