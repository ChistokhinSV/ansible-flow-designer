// The sections of a node's Details (AFD-43): General (identity, lifecycle, what the type adds, the
// last run), Inputs and outputs, Ports with their resolutions, Execution with task keywords. Fields
// save as you go, each one command (one undo step); only the binding is staged (Details.tsx).

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { type RefChoice, refChoices, resultFields } from '../../core/catalog/draft';
import { registerName } from '../../core/flow/dataNames';
import { acceptedAll } from '../../core/flow/decisions';
import { formatOf, purposeOf } from '../../core/flow/format';
import { SLUG } from '../../core/flow/ids';
import { BARE_KEYWORDS, keywordProblem } from '../../core/flow/keywords';
import { errorNodes, saveToLibraryRefusal } from '../../core/flow/library';
import type { FlowModel } from '../../core/flow/model';
import { modelOf, ROOT } from '../../core/flow/model';
import { portMenu } from '../../core/flow/portMenu';
import { diffFlows } from '../../core/flow/semanticDiff';
import { canMarkTested, contentStatus, nextStep } from '../../core/flow/status';
import type { FlowNode, HandlerKind, NodeStatus, TestedRecord } from '../../core/flow/types';
import { becomeStandsOut } from '../../core/lens/access';
import { fieldLabel } from '../../core/lens/changes';
import { nodePorts } from '../../core/run/view';
import { checkRun } from '../../core/run/words';
import { fieldProblem, type NodeProblem } from '../../core/view/nodeProblems';
import { changeWords } from '../../core/view/outsideChanges';
import { portHint } from '../../core/view/portHints';
import {
  appliesTo,
  EXECUTION_SETTINGS,
  inputDefaultOf,
  RUN_TIME_KEYS,
  SETTING_GROUPS,
  type SettingField,
  type SettingGroup,
  type SettingKey,
  settingProblem,
  settingText,
  settingValue,
  timingChoices,
  timingText,
} from '../../core/view/settings';
import { gapWords, hasGap, shownStatus } from '../../core/view/statusGap';
import { run } from '../actions';
import { send } from '../bus';
import { useCatalog } from '../catalog';
import { STATE_LABEL, TYPE_LABEL } from '../constants';
import { takesEdits } from '../editActions';
import { ContractEditor } from '../panels/ContractEditor';
import { Fold } from '../panels/Fold';
import { CommitField, ReadOnly } from '../panels/fields';
import { useStatusGap } from '../paramGaps';
import { runPortItem } from '../portActions';
import { YamlField, type YamlFieldHandle } from '../properties/YamlField';
import { useUi } from '../store';
import type { PortView } from '../viewModel';
import { levelView, nextRequirement, STATUS_ORDER } from '../viewModel';
import { ExprField } from './ExprField';
import {
  GROUP_NAMES,
  KeywordExtras,
  KeywordFolds,
  type KeywordGroup,
  keywordsSetIn,
} from './KeywordFields';
import { DetailsReadOnly, useDetailsReadOnly } from './readOnly';
import { TemplateField } from './TemplateField';
import { TimingField } from './TimingField';
import { UndoFold } from './UndoFold';
import { otherKeywords, WhenLoop } from './WhenLoop';

const HANDLERS: (HandlerKind | '')[] = ['', 'rollback', 'notify', 'retry', 'exclude'];

/** Identity, lifecycle and what the node's type adds; `context` when its level is the open one. */
const shortValue = (v: unknown): string => {
  if (v === undefined || v === null) return '(none)';
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return text.length > 140 ? `${text.slice(0, 139)}…` : text;
};

/** AFD-104 (round 3: R9): what an outside change did to this step, in words. */
function OutsideChange({ id }: { id: string }) {
  const change = useUi((s) => s.outside?.changes?.find((c) => c.id === id));
  if (!change || change.kind === 'removed') return null;
  return (
    <p className="afd-outside-step" data-outside-change={change.kind}>
      <span className="afd-swatch outside" aria-hidden="true" /> Changed outside the designer:{' '}
      {changeWords(change)}
    </p>
  );
}

/** Changes lens (AFD-57): what changed on this node since the compared version, field by field. */
function NodeChanges({ id }: { id: string }) {
  const on = useUi((s) => s.lens === 'changes');
  const compare = useUi((s) => s.lensFacts.compare);
  const doc = useUi((s) => s.snapshot?.doc);
  const change = useMemo(
    () =>
      on && compare?.state === 'ready' && compare.base && doc
        ? diffFlows(compare.base, doc).nodes.find((n) => n.id === id)
        : undefined,
    [on, compare, doc, id],
  );
  if (!change || !compare) return null;
  return (
    <section className="afd-section afd-node-changes" data-node-changes={change.kind}>
      <h3>Since {compare.label}</h3>
      {change.kind === 'added' ? (
        <p className="muted">Added</p>
      ) : (
        <dl>
          {change.fields.map((f) => (
            <div key={f.field}>
              <dt>{fieldLabel(f)}</dt>
              <dd className="mono">
                {shortValue(f.before)} → {shortValue(f.after)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

export function GeneralSection({
  node,
  context,
  problems = [],
}: {
  node: FlowNode;
  context?: boolean;
  problems?: readonly NodeProblem[];
}) {
  const patch = (p: Record<string, unknown>) => void updatePatch(node, p);
  const designable = node.type !== 'start' && node.type !== 'end';
  return (
    <div className="afd-details-page">
      <NodeChanges id={node.id} />
      <OutsideChange id={node.id} />
      {context ? (
        <p className="muted" data-level-context={node.id}>
          You are inside this subflow. Select a step to edit it; the subflow itself is described
          here.
        </p>
      ) : null}
      <CommitField
        label="Title"
        focusKey="title"
        value={node.title}
        problem={fieldProblem(problems, 'title', node)}
        onCommit={(v) => patch({ title: v })}
        validate={(v) => (v.trim() ? undefined : 'Required')}
      />
      {designable ? (
        <CommitField
          label="What it does"
          value={node.intent ?? ''}
          multiline
          onCommit={(v) => patch({ intent: v.trim() ? v : null })}
        />
      ) : null}
      {designable ? (
        <Lifecycle
          node={node}
          onSet={(status) =>
            // `tested` by hand takes a reason (AFD-44); a passing run sets it by itself.
            status === 'tested' ? useUi.getState().setTestedReason(node.id) : patch({ status })
          }
        />
      ) : null}
      <TypeFields node={node} patch={patch} />
      {node.type === 'subflow' && !context ? (
        <section className="afd-section">
          <h3>Inner steps</h3>
          <p className="muted">
            {node.subflow?.nodes?.length
              ? `${node.subflow.nodes.length} step(s) inside.`
              : 'No inner steps yet: open it and add the first one.'}
          </p>
          <button type="button" onClick={() => useUi.getState().setLevel(node.id)}>
            <span className="codicon codicon-arrow-right" aria-hidden="true" /> Open Subflow
          </button>
        </section>
      ) : null}
      <SaveToLibrary node={node} />
      {/* AFD-72: the ID matters to tools and hand-written YAML, not to a first flow; AFD-297: the
        key joins it (code reads it; a person names the step by its title). */}
      <Fold
        id="node-details"
        open={!!fieldProblem(problems, 'key', node)}
        summary={
          <>
            More: key <span className="mono">{node.key}</span> and ID
          </>
        }
      >
        <CommitField
          label="Key"
          value={node.key}
          mono
          problem={fieldProblem(problems, 'key', node)}
          onCommit={(v) => patch({ key: v })}
          validate={(v) => (SLUG.test(v) ? undefined : 'Lowercase words joined by dashes')}
        />
        <ReadOnly label="ID (fixed)" value={node.id} mono />
      </Fold>
      <LastRun id={node.id} />
    </div>
  );
}

/**
 * AFD-395: Save to Library… for a subflow, where the host saves subflows to a library
 * (config.saveToLibrary); the host opens its own dialog. Disabled with the reason on a library
 * copy and on a subflow with an error.
 */
function SaveToLibrary({ node }: { node: FlowNode }) {
  const on = useUi((s) => s.saveToLibrary && !s.viewer && s.mode === 'design');
  const snapshot = useUi((s) => s.snapshot);
  if (!on || !snapshot?.doc || node.type !== 'subflow') return null;
  const why = !takesEdits(snapshot)
    ? 'Fix the flow file first'
    : saveToLibraryRefusal(modelOf(snapshot.doc), node.id, errorNodes(snapshot.findings));
  return (
    <section className="afd-section" data-save-to-library={node.id}>
      <h3>Library</h3>
      <p className="muted">
        {why ?? 'Save this subflow as a flow of a library project, for other flows to copy.'}
      </p>
      <button
        type="button"
        disabled={!!why}
        title={why ?? 'Save this subflow to a library project'}
        onClick={() => send({ type: 'saveToLibrary', node: node.id })}
      >
        <span className="codicon codicon-library" aria-hidden="true" /> Save to Library…
      </button>
    </section>
  );
}

/** Inputs and outputs, with where each input comes from. */
export function IoSection({ node }: { node: FlowNode }) {
  return (
    <div className="afd-details-page">
      <ContractEditor
        title="Inputs"
        target={node.id}
        side="inputs"
        contract={node.inputs}
        withFrom
      />
      <ContractEditor
        title="Outputs"
        target={node.id}
        side="outputs"
        contract={node.outputs}
        withFrom
      />
    </div>
  );
}

/** Hosts the last run sent through each port of this node (M3; Run mode in M7). */
function LastRun({ id }: { id: string }) {
  const run = useUi((s) => s.run);
  const words = useUi((s) => s.embed.words);
  const ports = nodePorts(run?.summary, id);
  const failures = run?.summary?.failures.filter((f) => f.node === id) ?? [];
  if (run?.state !== 'done' || (!ports && failures.length === 0)) return null;
  return (
    <section className="afd-section" data-last-run={id}>
      <h3>Last {run.mode === 'check' ? checkRun(words) : 'run'}</h3>
      <ul className="afd-run-ports">
        {Object.entries(ports ?? {}).map(([port, hosts]) => (
          <li key={port} title={hosts.join(', ')}>
            <span className="mono">{port}</span> <span className="afd-chip">{hosts.length}</span>{' '}
            <span className="muted">
              {hosts.slice(0, 4).join(', ')}
              {hosts.length > 4 ? ', …' : ''}
            </span>
          </li>
        ))}
        {failures.map((f) => (
          <li key={`${f.host}|${f.task}`} className="afd-run-failure">
            <span className="codicon codicon-error" aria-hidden="true" /> {f.host}:{' '}
            {f.msg ?? f.task}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Keywords and approval fields go as a whole: with what this step had when they were made, so a
 * field beside them that was left a moment before, and is not back yet, is not written over.
 */
export function updatePatch(node: FlowNode, p: Record<string, unknown>) {
  const { impl, approval } = node;
  return run({
    kind: 'updateNode',
    id: node.id,
    patch: p,
    ...('keywords' in p || 'approval' in p ? { was: { keywords: impl?.keywords, approval } } : {}),
  });
}

/** What a format 2 tested record says (AFD-50). */
export function testedText(r: TestedRecord): string {
  if (r.run)
    return `Tested by run ${r.run}${r.flow_version !== undefined ? ` of flow version ${r.flow_version}` : ''}${r.commit ? ` at ${r.commit.slice(0, 10)}` : ''}`;
  const who = [r.by, r.at].filter(Boolean).join(', ');
  return `Tested by hand: ${r.reason ?? ''}${who ? ` (${who})` : ''}`;
}

/**
 * The lifecycle stepper. Format 1 sets a status by hand. Format 2 (AFD-50) shows the status the
 * content gives, the tested record, and the two things set by hand: Mark Tested… and Clear Tested.
 */
export function Lifecycle({ node, onSet }: { node: FlowNode; onSet(s: NodeStatus): void }) {
  const doc = useUi((s) => s.snapshot?.doc);
  // AFD-327: a viewer shows where a step stands; what to do next is for who edits it.
  const viewer = useUi((s) => s.viewer);
  const v2 = !!doc && formatOf(doc) >= 2;
  const status = node.status ?? 'draft';
  // AFD-328, AFD-334: implemented by its binding, but the module lacks a required parameter or the
  // role is not in the project: the stepper stands at specified, and says why.
  const lack = useStatusGap(node);
  const current = STATUS_ORDER.indexOf(shownStatus(status, lack));
  const next = v2 && doc ? nextStep(doc, node) : nextRequirement(node);
  const gap = hasGap(lack) && (status === 'implemented' || status === 'tested');
  return (
    <section className="afd-section" data-lifecycle={v2 ? 'derived' : 'manual'}>
      <h3>Lifecycle</h3>
      <ol className={`afd-stepper${v2 ? ' read' : ''}`}>
        {STATUS_ORDER.map((s, i) => (
          <li key={s} className={i < current ? 'done' : i === current ? 'current' : ''}>
            {v2 || viewer ? (
              <span aria-current={i === current ? 'step' : undefined}>{s}</span>
            ) : (
              <button
                type="button"
                onClick={() => onSet(s)}
                aria-current={i === current ? 'step' : undefined}
                title={`Set status to ${s}`}
              >
                {s}
              </button>
            )}
          </li>
        ))}
      </ol>
      {v2 && node.tested ? (
        <p className="muted" data-tested-record>
          {testedText(node.tested)}
        </p>
      ) : null}
      {gap ? (
        <p
          className="afd-lifecycle-gap"
          data-params-missing={lack.params.join(',') || undefined}
          data-role-missing={lack.role}
        >
          <span className="codicon codicon-warning" aria-hidden="true" /> {gapWords(lack)}: the step
          does not run until{' '}
          {lack.params.length
            ? 'they are set on the Binding tab'
            : lack.role
              ? 'the role is added to the project, or another is bound'
              : 'this is fixed'}
          .
        </p>
      ) : null}
      {next && !viewer && !gap ? <p className="muted">Next: {next}</p> : null}
      {!viewer && v2 && doc && (status === 'tested' || (canMarkTested(doc, node) && !gap)) ? (
        <div className="afd-inline-actions">
          {status === 'tested' ? (
            <button type="button" className="secondary" onClick={() => onSet(contentStatus(node))}>
              Clear Tested
            </button>
          ) : (
            <button type="button" className="secondary" onClick={() => onSet('tested')}>
              <span className="codicon codicon-verified" aria-hidden="true" /> Mark Tested…
            </button>
          )}
        </div>
      ) : null}
    </section>
  );
}

/**
 * A decision's condition (AFD-227): a bare expression, completed with what the node can read; a
 * variable picked that is not an input yet becomes one in the same edit.
 */
function ConditionField({
  node,
  patch,
}: {
  node: FlowNode;
  patch(p: Record<string, unknown>): void;
}) {
  const flowDoc = useUi((s) => s.snapshot?.doc);
  const choices = useMemo(
    () => (flowDoc ? refChoices(modelOf(flowDoc), node).filter((c) => !c.expose) : []),
    [flowDoc, node],
  );
  return (
    <ExprField
      label="Condition (evaluated per host)"
      value={node.condition ?? ''}
      choices={choices}
      placeholder="facts.version is version('17.9', '<')"
      onCommit={(v, inputs) =>
        patch({
          condition: v.trim() ? v : null,
          ...(Object.keys(inputs).length ? { inputs } : {}),
        })
      }
    />
  );
}

/** A step's own registered result as something an expression reads, with its documented fields. */
function resultChoice(name: string, returns: Parameters<typeof resultFields>[0]): RefChoice {
  return { name, label: name, detail: "this step's result", fields: resultFields(returns) };
}

export function TypeFields({
  node,
  patch,
}: {
  node: FlowNode;
  patch(p: Record<string, unknown>): void;
}) {
  switch (node.type) {
    case 'decision':
      return <ConditionField node={node} patch={patch} />;
    case 'end':
      return (
        <>
          <OutcomeField node={node} patch={patch} />
          <ResultField node={node} patch={patch} />
          <SummaryField node={node} patch={patch} />
        </>
      );
    case 'join':
      return (
        <div className="afd-field">
          <label htmlFor="afd-join">Join mode (per host)</label>
          <select
            id="afd-join"
            value={node.join_mode ?? 'all'}
            onChange={(e) => patch({ join_mode: e.target.value })}
          >
            <option value="all">all: every branch delivered the host</option>
            <option value="any">any: at least one branch</option>
          </select>
        </div>
      );
    case 'parallel':
      return (
        <CommitField
          label="Branches"
          value={String(node.branches ?? 2)}
          onCommit={(v) => patch({ branches: Number(v) })}
          validate={(v) => (/^[0-9]+$/.test(v) && Number(v) >= 2 ? undefined : 'At least 2')}
        />
      );
    case 'approval':
      return <ApprovalFields node={node} patch={patch} />;
    default:
      return null;
  }
}

/**
 * AFD-297: what a step does about failures and changes, on the Behavior tab: its purpose when it
 * handles failures, and handlers (notify, runs when notified, listens to).
 */
export function HandlingFields({
  node,
  patch,
}: {
  node: FlowNode;
  patch(p: Record<string, unknown>): void;
}) {
  switch (node.type) {
    case 'task':
    case 'subflow':
      return (
        <>
          <div className="afd-field">
            <label htmlFor="afd-purpose">Purpose in failure handling</label>
            <select
              id="afd-purpose"
              value={purposeOf(node) ?? ''}
              onChange={(e) => patch({ purpose: e.target.value || null })}
            >
              {HANDLERS.map((h) => (
                <option key={h} value={h}>
                  {h || 'none'}
                </option>
              ))}
            </select>
          </div>
          <div className="afd-field afd-check">
            <label>
              <input
                type="checkbox"
                checked={node.verifies_recovery === true}
                onChange={(e) => patch({ verifies_recovery: e.target.checked ? true : null })}
                data-verifies-recovery
              />{' '}
              Verifies the recovery
            </label>
            <span className="afd-help">
              For a step that checks a host after a rollback. Only a host that passes it reads
              “recovery verified” in a run; without one a run says that the rollback ran, not that
              the host is sound again.
            </span>
          </div>
          <div className="afd-field afd-check">
            <label>
              <input
                type="checkbox"
                checked={node.verifies_change === true}
                onChange={(e) => patch({ verifies_change: e.target.checked ? true : null })}
                data-verifies-change
              />{' '}
              Verifies the change
            </label>
            <span className="afd-help">
              For a step that checks a device is as the flow meant it to be after a change. A host
              whose real changes all came before a passed step like this reads “effect verified”
              after a run; without one a real change reads “effect unknown”.
            </span>
          </div>
          {node.type === 'task' ? <NotifyFields node={node} patch={patch} /> : null}
        </>
      );
    default:
      return null;
  }
}

/**
 * AFD-292: notify links. A step notifies handlers of its level (by key) or topics; a handler step
 * runs only for the hosts on which a step notifying it changed something.
 */
function NotifyFields({
  node,
  patch,
}: {
  node: FlowNode;
  patch(p: Record<string, unknown>): void;
}) {
  const level = useUi((s) => s.level);
  const doc = useUi((s) => s.snapshot?.doc);
  const here = (doc ? modelOf(doc).levels.get(level)?.nodes : undefined) ?? [];
  const handlers = here.filter((n) => n.notified && n.id !== node.id);
  const names = [
    ...new Set([
      ...handlers.map((n) => n.key),
      ...handlers.flatMap((n) => n.notified?.listen ?? []),
    ]),
  ];
  return (
    <>
      <CommitField
        label="Notifies"
        help={`Handlers (their keys) or topics, commas between: they run on the hosts this step changed.${names.length ? ` Here: ${names.join(', ')}.` : ''}`}
        value={(node.notify ?? []).join(', ')}
        placeholder={names.length ? names.slice(0, 3).join(', ') : 'restart-web'}
        onCommit={(v) => patch({ notify: namesOf(v) })}
      />
      <div className="afd-field afd-check">
        <label>
          <input
            type="checkbox"
            checked={!!node.notified}
            onChange={(e) => patch({ notified: e.target.checked ? (node.notified ?? {}) : null })}
          />{' '}
          Runs when notified
        </label>
        <span className="afd-help">
          A handler: it runs only for the hosts a notifying step changed.
        </span>
      </div>
      {node.notified ? (
        <CommitField
          label="Listens to"
          help="Topics it answers to besides its key, commas between."
          value={(node.notified.listen ?? []).join(', ')}
          placeholder="web settings changed"
          onCommit={(v) => patch({ notified: { listen: namesOf(v) } })}
        />
      ) : null}
    </>
  );
}

/** Names typed as a list: commas or new lines between them. */
const namesOf = (text: string) =>
  text
    .split(/[,\n]/)
    .map((n) => n.trim())
    .filter(Boolean);

/**
 * AFD-273: who decides an approval, who is told, what they read. Runners that wait for a person
 * (Ansible Flow Server) read them; AWX sets its approvers in AWX.
 */
function ApprovalFields({
  node,
  patch,
}: {
  node: FlowNode;
  patch(p: Record<string, unknown>): void;
}) {
  const fields = node.approval ?? {};
  const set = (change: Record<string, unknown>) => patch({ approval: { ...fields, ...change } });
  // AFS-224: with Approvers empty, who will be asked, where the host knows (the server).
  const implied = useUi((s) => s.impliedApprovers);
  const asks =
    implied && !(fields.approvers ?? []).length
      ? `Empty, so it asks: ${implied.length ? implied.join(', ') : 'an administrator'}`
      : undefined;
  return (
    <>
      <CommitField
        label="Approvers"
        // AFS-254: where the host says who an empty field asks, the help does not guess.
        help={
          asks
            ? 'Users or groups who may decide, commas between.'
            : 'Users or groups who may decide, commas between. Empty: whoever the runner lets approve.'
        }
        {...(asks ? { title: asks, note: asks } : {})}
        value={(fields.approvers ?? []).join(', ')}
        placeholder="e.g. change-board, dana"
        onCommit={(v) => set({ approvers: namesOf(v) })}
      />
      <CommitField
        label="Notify"
        help="Users or groups told that it waits, besides the approvers."
        value={(fields.notify ?? []).join(', ')}
        placeholder="e.g. netops-oncall"
        onCommit={(v) => set({ notify: namesOf(v) })}
      />
      {/* AFD-466: rendered by the run as a summary is: Markdown with {{ }} values. */}
      <TemplateField
        node={node}
        label="Message"
        help="What the approvers check before deciding: Markdown with {{ }} values, rendered by the run as the summary is."
        value={fields.message ?? ''}
        placeholder="Check the change ticket and the window for {{ afd_hosts | length }} hosts"
        onCommit={(v, inputs) =>
          patch({
            approval: { ...fields, message: v },
            ...(Object.keys(inputs).length ? { inputs } : {}),
          })
        }
      />
      <SummaryField node={node} patch={patch} />
      <p className="muted" data-approval-note>
        Ansible Flow Server asks these people. AWX workflows set their approvers in AWX; local runs
        approve by themselves.
      </p>
    </>
  );
}

/**
 * AFD-460: how an end ends. The third choice stops the run for every host, so it is asked once
 * more before it is set: it changes what happens to hosts that never come near this end.
 */
function OutcomeField({
  node,
  patch,
}: {
  node: FlowNode;
  patch(p: Record<string, unknown>): void;
}) {
  const [asking, setAsking] = useState(false);
  const value = node.outcome !== 'failed' ? 'success' : node.stops_run ? 'stop' : 'failed';
  return (
    <div className="afd-field">
      <label htmlFor="afd-outcome">Outcome</label>
      <select
        id="afd-outcome"
        value={asking ? 'stop' : value}
        onChange={(e) => {
          const v = e.target.value;
          setAsking(v === 'stop' && value !== 'stop');
          if (v !== 'stop') patch({ outcome: v, ...(node.stops_run ? { stops_run: null } : {}) });
        }}
      >
        <option value="success">success</option>
        <option value="failed">failed</option>
        <option value="stop">failed, and stops the run</option>
      </select>
      {asking ? (
        <div className="afd-stop-ask" data-stop-ask>
          <span>
            A host that ends here will stop the run for every host: steps that have not started are
            not started for anybody, a task already running finishes, and the run ends failed.
          </span>
          <span className="afd-stop-ask-buttons">
            <button
              type="button"
              data-stop-confirm
              onClick={() => {
                setAsking(false);
                patch({ stops_run: true });
              }}
            >
              Stop the Run Here
            </button>
            <button type="button" className="secondary" onClick={() => setAsking(false)}>
              Cancel
            </button>
          </span>
        </div>
      ) : value === 'stop' ? (
        <span className="afd-help">
          A host that ends here stops the run for every host. Hosts still going stop before their
          next step; a task already running finishes.
        </span>
      ) : null}
    </div>
  );
}

/**
 * AFD-459: an end's result label: the word a run's count shows for the hosts that end here
 * ("2 upgraded · 1 skipped"). An end inside a subflow is an exit: no host ends there.
 */
function ResultField({ node, patch }: { node: FlowNode; patch(p: Record<string, unknown>): void }) {
  const top = useUi((s) =>
    s.snapshot?.doc ? modelOf(s.snapshot.doc).nodes.get(node.id)?.level : undefined,
  );
  if (top !== ROOT) return null;
  return (
    <CommitField
      label="Result label"
      help={`A few words for what a host that ends here came to. A run counts its hosts by the end they reached and shows this word; left empty, it shows the title (${node.title || node.key}).`}
      value={node.result ?? ''}
      placeholder={node.outcome === 'failed' ? 'e.g. failed' : 'e.g. upgraded, skipped'}
      onCommit={(v) => patch({ result: v.trim() ? v.trim() : null })}
    />
  );
}

/**
 * AFD-439: what the step tells the person, computed by the run: a template rendered once with the
 * values of the hosts that reached it.
 */
function SummaryField({
  node,
  patch,
}: {
  node: FlowNode;
  patch(p: Record<string, unknown>): void;
}) {
  const inputs = Object.keys(node.inputs ?? {});
  const top = useUi((s) =>
    s.snapshot?.doc ? modelOf(s.snapshot.doc).nodes.get(node.id)?.level : undefined,
  );
  // An end inside a subflow is one of its exits: the run does not end there.
  if (node.type === 'end' && top !== ROOT) return null;
  return (
    <TemplateField
      node={node}
      label="Summary"
      help={`${
        node.type === 'approval'
          ? 'What the approvers read, computed by the run'
          : 'What the finished run says, computed by the run'
      }: Markdown with {{ }} values, rendered once for the hosts that reach this step. It reads ${
        inputs.length ? `the inputs (${inputs.join(', ')})` : "the step's inputs"
      } as the first host has them, afd_hosts (the hosts here) and afd_each (each host's inputs).`}
      value={node.summary ?? ''}
      placeholder={
        node.type === 'approval'
          ? '{{ afd_hosts | length }} hosts will reboot: {{ afd_hosts | join(", ") }}'
          : 'Upgraded {{ afd_hosts | length }} hosts to {{ target_version }}'
      }
      onCommit={(v, inputs) =>
        patch({
          summary: v.trim() ? v : null,
          ...(Object.keys(inputs).length ? { inputs } : {}),
        })
      }
    />
  );
}

/** One port: state, where it leads, a menu button, and quick resolutions for open fail ports. */
export function PortRow({
  model,
  node,
  port,
  target,
  reason,
}: {
  model: FlowModel;
  node: string;
  port: PortView;
  target: string;
  reason?: string;
}) {
  const openPortMenu = useUi((s) => s.openPortMenu);
  const ref = { node, port: port.name };
  const wired = port.state === 'connected' && port.direction === 'out';
  let text: string = STATE_LABEL[port.state];
  if (wired) text = `→ ${target}`;
  else if (reason) text = `${STATE_LABEL[port.state]}: ${reason}`;
  else if (port.state === 'open-fail') text = 'open: wire it to a handler, or Accept with Reason…';
  // Mockup 03: the first suggestions inline, plus Accept with Reason….
  const quick =
    port.state === 'open-fail'
      ? (portMenu(model, ref)?.items ?? []).filter(
          (i, n) => (i.kind === 'pattern' && n < 2) || i.kind === 'decide',
        )
      : [];
  return (
    <li className={`state-${port.state}`} data-port-row={port.name}>
      <span
        className={`afd-swatch port state-${port.state} tone-${port.tone}`}
        aria-hidden="true"
      />
      <span className="mono" title={portHint(port.name, model.nodes.get(node)?.node.type)}>
        {port.name}
      </span>
      <span className="muted">{text}</span>
      <button
        type="button"
        className="icon"
        aria-label={`Options for port ${port.name}`}
        title="Options"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          openPortMenu({ ref, x: r.left - 230, y: r.bottom + 4 });
        }}
      >
        <span className="codicon codicon-ellipsis" aria-hidden="true" />
      </button>
      {quick.length > 0 ? (
        <span className="afd-port-quick">
          {quick.map((item) => (
            <button
              key={item.label}
              type="button"
              className="link"
              onClick={() => void runPortItem(item, ref)}
            >
              {item.label}
            </button>
          ))}
        </span>
      ) : null}
    </li>
  );
}

export function PortsSection({ id }: { id: string }) {
  const snapshot = useUi((s) => s.snapshot);
  if (!snapshot?.doc) return null;
  const model = modelOf(snapshot.doc);
  const entry = model.nodes.get(id);
  if (!entry) return null;
  const view = levelView(snapshot, {}, entry.level).nodes.find((n) => n.node.id === id);
  const edges = model.levels.get(entry.level)?.edges ?? [];
  const decisions = snapshot.doc.decisions ?? [];
  const row = (p: PortView) => (
    <PortRow
      key={p.name}
      model={model}
      node={id}
      port={p}
      target={
        model.nodes.get(
          edges.find((e) => e?.from?.node === id && e.from.port === p.name)?.to.node ?? '',
        )?.node.title ?? ''
      }
      reason={decisions.find((d) => d?.node === id && d.port === p.name)?.reason}
    />
  );
  // AFD-297: the ports a step has; the optional ones it could have wait behind a fold.
  const ports = view?.ports ?? [];
  const more = ports.filter((p) => p.state === 'available');
  return (
    <section className="afd-section" data-section="ports">
      <h3>Ports</h3>
      <ul className="afd-ports">{ports.filter((p) => p.state !== 'available').map(row)}</ul>
      {more.length ? (
        <Fold id="ports-more" summary={`More ports: ${more.map((p) => p.name).join(', ')}`}>
          <ul className="afd-ports">{more.map(row)}</ul>
        </Fold>
      ) : null}
    </section>
  );
}

/** A label as it reads inside a sentence: "Max fail percentage" → "max fail percentage". */
const inline = (label: string) => label.charAt(0).toLowerCase() + label.slice(1);

/**
 * A fold's summary: what it holds and how much is set (AFD-103, round 3: R1). The participant did
 * not find Timing behind four closed folds that said only their group names.
 */
function groupSummary(group: string, names: readonly string[], set: number): string {
  const only = names.length === 1 && names[0]?.toLowerCase() === group.toLowerCase();
  return `${group}${only ? '' : `: ${names.join(', ')}`}${set ? ` · ${set} set` : ''}`;
}

export function ExecutionSection({
  node,
  problems = [],
}: {
  node: FlowNode;
  problems?: readonly NodeProblem[];
}) {
  const set = (key: SettingKey, value: unknown) =>
    void updatePatch(node, { settings: { [key]: value } });
  const settings = node.settings ?? {};
  const format = useUi((s) => (s.snapshot?.doc ? formatOf(s.snapshot.doc) : 1));
  // AFD-71: task keywords go on the task a binding generates.
  const keywords =
    node.type === 'task' || (node.type === 'subflow' && !node.subflow?.nodes?.length);
  // AFD-44: grouped as an operator reads a play: where it runs, as whom, when, and its tags.
  // AFD-71: only what the code uses on this node, and anything already set (to clear it).
  const fields = (group: SettingGroup) =>
    EXECUTION_SETTINGS.filter(
      (s) =>
        s.group === group &&
        (s.format ?? 1) <= format &&
        format <= (s.formatMax ?? format) &&
        (appliesTo(s, node) || settings[s.key] !== undefined),
    );
  // AFD-453: a step that takes task keywords has fields for some in Targeting and Privilege.
  const takesKeywords = keywords && !keywordsBlocked(node.impl);
  const extras = (g: SettingGroup): g is KeywordGroup =>
    takesKeywords && (g === 'Targeting' || g === 'Privilege');
  const saveKeywords = (next: Record<string, unknown>) =>
    void updatePatch(node, { keywords: Object.keys(next).length ? next : null });
  const groups = SETTING_GROUPS.filter((g) => fields(g).length > 0 || extras(g));
  const setIn = (group: SettingGroup) =>
    fields(group).filter((s) => settings[s.key] !== undefined).length +
    (extras(group) ? keywordsSetIn(group, node) : 0);
  // AFD-103 (round 3: R2): Until offers the result's fields, from the module's returns.
  const module = node.impl?.kind === 'module' && node.impl.ref ? node.impl.ref : undefined;
  const doc = useCatalog(module ? { op: 'doc', fqcn: module } : null, `doc:module:${module}`);
  const result = registerName(node);
  const returns = Object.keys(doc.data?.returns ?? {});
  const untilExample = returns.includes('stdout')
    ? `'ready' in ${result}.stdout`
    : returns.includes('rc')
      ? `${result}.rc == 0`
      : `${result} is succeeded`;
  const flowDoc = useUi((s) => s.snapshot?.doc);
  // AFD-112 (round 4: Q4): a value given at run time reads with its input's default.
  const timing = timingText(
    settings,
    result,
    flowDoc ? inputDefaultOf(flowDoc.flow, node) : undefined,
  );
  const timingRefs = useMemo(
    () => (flowDoc ? timingChoices(refChoices(modelOf(flowDoc), node), node) : []),
    [flowDoc, node],
  );
  // AFD-227: Until reads the step's inputs and its own result, with the result's fields.
  const untilRefs = useMemo(
    () => [
      ...(flowDoc ? refChoices(modelOf(flowDoc), node).filter((c) => !c.expose) : []),
      resultChoice(result, doc.data?.returns),
    ],
    [flowDoc, node, result, doc.data],
  );
  // AFD-106: what the Access lens would flag, asked here with the lens off too.
  const becomeFlagged = useMemo(
    () =>
      !!flowDoc &&
      becomeStandsOut(modelOf(flowDoc), node) &&
      !acceptedAll(flowDoc).some((a) => a.area === 'lens' && a.what === `access:become:${node.id}`),
    [flowDoc, node],
  );
  return (
    <div className="afd-details-page">
      {keywords ? <WhenLoopFor node={node} /> : null}
      {groups.map((group) => (
        <section className="afd-section" key={group} data-setting-group={group}>
          <Fold
            id={`execution-${group}`}
            // AFD-72: each group folded with what is set in it; open while it has a value or a
            // problem. AFD-103: Timing is open on a module step until the person closes it.
            open={
              groups.length === 1 ||
              setIn(group) > 0 ||
              fields(group).some((s) => fieldProblem(problems, `settings.${s.key}`, node))
            }
            defaultOpen={group === 'Timing' && !!module}
            summary={groupSummary(
              group,
              [
                ...fields(group).map((s) => inline(s.label)),
                ...(extras(group) ? GROUP_NAMES[group] : []),
              ],
              setIn(group),
            )}
          >
            {fields(group).map((s) => {
              const value = settings[s.key];
              const unused = appliesTo(s, node) ? undefined : (
                <p className="muted" data-setting-unused={s.key}>
                  Not used on a {TYPE_LABEL[node.type].toLowerCase()} node: clear it.
                </p>
              );
              if (s.kind === 'bool')
                return (
                  <div key={s.key}>
                    <label className="afd-check">
                      <input
                        type="checkbox"
                        checked={value === true}
                        onChange={(e) => set(s.key, e.target.checked ? true : null)}
                      />
                      {s.label} <span className="muted">{s.help}</span>
                    </label>
                    {unused}
                  </div>
                );
              const until = s.key === 'until';
              // AFD-112: Retries, Delay and Timeout take an input with @ where the step uses them
              // (an approval's timeout stays a duration: AWX needs a number).
              if (RUN_TIME_KEYS.includes(s.key) && node.type !== 'approval' && !unused)
                return (
                  <div key={s.key}>
                    <TimingField
                      node={node}
                      flow={flowDoc?.flow}
                      field={s as SettingField & { key: 'retries' | 'delay' | 'timeout' }}
                      label={`${s.label} · ${s.help}`}
                      choices={timingRefs}
                      problem={fieldProblem(problems, `settings.${s.key}`, node)}
                      onCommit={(v, inputs) =>
                        void updatePatch(node, {
                          settings: { [s.key]: v },
                          ...(Object.keys(inputs).length ? { inputs } : {}),
                        })
                      }
                    />
                    {unused}
                  </div>
                );
              // AFD-227: Until is a bare expression, completed with the step's result.
              if (until)
                return (
                  <div key={s.key}>
                    <ExprField
                      label={`${s.label} · ${s.help}; it reads ${result} (the result) and the inputs`}
                      value={settingText(value, s)}
                      choices={untilRefs}
                      placeholder={untilExample}
                      problem={fieldProblem(problems, `settings.${s.key}`, node)}
                      validate={(v) => settingProblem(s, v, node.type !== 'approval')}
                      onCommit={(v, inputs) =>
                        void updatePatch(node, {
                          settings: { [s.key]: settingValue(s, v) },
                          ...(Object.keys(inputs).length ? { inputs } : {}),
                        })
                      }
                    />
                    {unused}
                  </div>
                );
              return (
                <div key={s.key}>
                  <CommitField
                    label={`${s.label} · ${s.key === 'timeout' && node.type === 'approval' ? 'How long the approval waits (in AWX or on the server) before its hosts take the timeout port (30m, 4h)' : s.help}`}
                    value={settingText(value, s)}
                    mono
                    problem={fieldProblem(problems, `settings.${s.key}`, node)}
                    validate={(v) => settingProblem(s, v, node.type !== 'approval')}
                    onCommit={(v) => set(s.key, settingValue(s, v))}
                  />
                  {unused}
                </div>
              );
            })}
            {extras(group) ? (
              <KeywordExtras
                group={group}
                node={node}
                save={saveKeywords}
                {...(format >= 2
                  ? {
                      moveBecomeUser: (user: string, rest: Record<string, unknown>) =>
                        void updatePatch(node, {
                          settings: { become_user: user },
                          keywords: Object.keys(rest).length ? rest : null,
                        }),
                    }
                  : {})}
              />
            ) : null}
            {/* AFD-106 (round 3: R10): keeping a become the Access lens flags needs a reason. */}
            {group === 'Privilege' && becomeFlagged ? (
              <p className="muted" data-become-flagged>
                The Access lens flags this step's Become: none of the steps wired to it run as root.
                If it needs root, accept the finding with a reason, so others know why.{' '}
                <button
                  type="button"
                  className="link"
                  onClick={() =>
                    useUi.getState().setAccept({
                      id: `access:become:${node.id}`,
                      node: node.id,
                      title: `${node.title} escalates privileges, unlike its neighbours`,
                    })
                  }
                >
                  Accept with Reason…
                </button>
              </p>
            ) : null}
            {/* AFD-103 (round 3: R2): how the fields combine, as the generated task runs. */}
            {group === 'Timing' && timing ? (
              <p className="muted afd-timing-text" data-timing-text>
                {timing}
              </p>
            ) : null}
          </Fold>
        </section>
      ))}
      {takesKeywords ? <KeywordFolds node={node} save={saveKeywords} /> : null}
      {keywords ? <TaskKeywords node={node} /> : null}
    </div>
  );
}

/**
 * The common task keywords, one click each (AFD-103, round 3: R3). A complete line is saved at
 * once; one that needs a value puts the caret there (or selects the value to replace).
 */
const KEYWORD_CHIPS: readonly {
  key: string;
  line: string;
  help: string;
  commit?: boolean;
  select?: number;
}[] = [
  {
    key: 'throttle',
    line: 'throttle: 1',
    help: 'How many hosts run the task at once',
    select: 1,
  },
  {
    key: 'delegate_facts',
    line: 'delegate_facts: true',
    help: 'With delegate to: facts gathered go to the host the task ran on',
    commit: true,
  },
  {
    key: 'async',
    line: 'async: 600\npoll: 10',
    help: 'Let a long task run in the background: at most this many seconds, checked every poll seconds',
  },
];

/** AFD-44: why a step takes no task keywords, shown rather than hiding the fields. */
const keywordsBlocked = (impl: FlowNode['impl']): string | undefined =>
  !impl?.ref
    ? 'Bind a module or role first: task keywords go on the task the binding generates.'
    : impl.kind === 'playbook'
      ? 'A playbook binding takes no task keywords (import_playbook has none).'
      : undefined;

/** AFD-227: what a keyword's expression can read: the node's variables and its own result. */
function useKeywordChoices(node: FlowNode): RefChoice[] {
  const impl = node.impl;
  const flowDoc = useUi((s) => s.snapshot?.doc);
  const module = impl?.kind === 'module' && impl.ref ? impl.ref : undefined;
  const doc = useCatalog(module ? { op: 'doc', fqcn: module } : null, `doc:module:${module}`);
  const result = registerName(node);
  return useMemo(
    () => [
      ...(flowDoc ? refChoices(modelOf(flowDoc), node).filter((c) => !c.expose) : []),
      ...(module ? [resultChoice(result, doc.data?.returns)] : []),
    ],
    [flowDoc, node, module, result, doc.data],
  );
}

/** AFD-452: the keywords most steps use, as fields, first under How it runs. */
function WhenLoopFor({ node }: { node: FlowNode }) {
  const choices = useKeywordChoices(node);
  return (
    <WhenLoop
      node={node}
      blocked={keywordsBlocked(node.impl)}
      choices={choices}
      onChange={(keywords, inputs) =>
        void updatePatch(node, {
          keywords: Object.keys(keywords).length ? keywords : null,
          ...(Object.keys(inputs).length ? { inputs } : {}),
        })
      }
    />
  );
}

/**
 * Ansible task keywords on the binding (AFD-26): when, loop, ignore_errors and the like, written on
 * the generated task as they are. What the flow models itself is refused with where it goes.
 * AFD-103 (round 3: R3): a fold of their own, out of Tags, named by what they hold.
 */
function TaskKeywords({ node }: { node: FlowNode }) {
  const id = useId();
  const box = useRef<YamlFieldHandle>(null);
  const impl = node.impl;
  // AFD-227: the YAML box completes with the node's variables and its own result; a variable
  // picked that is not an input yet is added with the keywords.
  const choices = useKeywordChoices(node);
  // AFD-452: the keywords a field shows (When and loop) are edited there; the box holds the rest.
  const others = otherKeywords(impl?.keywords, impl?.kind);
  const fielded = Object.fromEntries(
    Object.entries(impl?.keywords ?? {}).filter(([k]) => !(k in others)),
  );
  const present = Object.keys(others);
  const [picked, setPicked] = useState<Record<string, NonNullable<RefChoice['field']>>>({});
  // AFD-44: shown, disabled, with why, rather than missing.
  const blocked = keywordsBlocked(impl);
  return (
    <section className="afd-section" data-keywords>
      <Fold
        id="execution-keywords"
        open={present.length > 0}
        summary={`Other keywords: throttle, async, connection…${present.length ? ` · ${present.length} set` : ''}`}
      >
        {blocked || !impl ? (
          <div className="afd-field" data-keywords-blocked>
            <label htmlFor={id}>Other keywords</label>
            <textarea
              id={id}
              className="afd-input mono"
              rows={2}
              disabled
              aria-describedby={`${id}-why`}
            />
            <p id={`${id}-why`} className="muted">
              {blocked}
            </p>
          </div>
        ) : (
          <div className="afd-field">
            <label htmlFor={id}>
              Other keywords · <span className="muted">YAML written on the generated task</span>
            </label>
            <fieldset className="afd-keyword-chips">
              <legend className="afd-sr-only">Add a task keyword</legend>
              {KEYWORD_CHIPS.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  className="chip-button mono"
                  title={c.help}
                  data-keyword-chip={c.key}
                  disabled={present.includes(c.key)}
                  onClick={() => box.current?.add(c.line, { commit: c.commit, select: c.select })}
                >
                  + {c.key}
                </button>
              ))}
            </fieldset>
            <YamlField
              ref={box}
              typedAs="Other keywords"
              id={id}
              rows={4}
              bareKeys={BARE_KEYWORDS}
              choices={choices}
              onAddInput={(c) => {
                const { name, field } = c;
                if (field) setPicked((p) => ({ ...p, [name]: field }));
              }}
              value={present.length ? others : undefined}
              placeholder={'throttle: 1\nconnection: local'}
              validate={(v) => {
                if (v === null || v === undefined) return undefined;
                if (typeof v !== 'object' || Array.isArray(v)) return 'A map of keyword: value';
                for (const k of Object.keys(v)) {
                  const problem = keywordProblem(k);
                  if (problem) return problem;
                }
                return undefined;
              }}
              onChange={(v) => {
                // Only the picked inputs the keywords still read.
                const text = JSON.stringify(v ?? null);
                const inputs = Object.fromEntries(
                  Object.entries(picked).filter(([n]) => new RegExp(`\\b${n}\\b`).test(text)),
                );
                // The fields' keywords stay; one typed here too is the box's (the newer).
                const all = { ...fielded, ...((v as Record<string, unknown> | null) ?? {}) };
                void updatePatch(node, {
                  keywords: Object.keys(all).length ? all : null,
                  ...(Object.keys(inputs).length ? { inputs } : {}),
                });
              }}
            />
          </div>
        )}
      </Fold>
    </section>
  );
}

/** AFD-297: the Behavior tab: ports, failure handling and handlers, then how the step runs. */
export function BehaviorSection({
  node,
  problems = [],
  at,
}: {
  node: FlowNode;
  problems?: readonly NodeProblem[];
  /** Opened from a link to the execution settings: scrolled there. */
  at?: 'execution';
}) {
  const patch = (p: Record<string, unknown>) => void updatePatch(node, p);
  const designable = node.type !== 'start' && node.type !== 'end';
  const handled = node.type === 'task' || node.type === 'subflow';
  useEffect(() => {
    if (at === 'execution')
      document.querySelector('[data-section="execution"]')?.scrollIntoView?.({ block: 'start' });
  }, [at]);
  // AFD-452: Code mode changes what a step's task says, as its binding, not the graph: ports and
  // failure handling only read there.
  const outer = useDetailsReadOnly();
  const graphOnly = useUi((s) => s.mode === 'code');
  const flowDoc = useUi((s) => s.snapshot?.doc);
  return (
    <div className="afd-details-page">
      <DetailsReadOnly.Provider value={outer || graphOnly}>
        <fieldset className="afd-editable" disabled={graphOnly} data-graph-part>
          <PortsSection id={node.id} />
          {handled ? (
            <section className="afd-section" data-section="handling">
              <h3>Failures and handlers</h3>
              <HandlingFields node={node} patch={patch} />
            </section>
          ) : null}
        </fieldset>
      </DetailsReadOnly.Provider>
      {handled && flowDoc ? <UndoFold node={node} model={modelOf(flowDoc)} /> : null}
      {designable ? (
        <section className="afd-section" data-section="execution">
          <h3>How it runs</h3>
          <ExecutionSection node={node} problems={problems} />
        </section>
      ) : null}
    </div>
  );
}
