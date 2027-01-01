// "Design vs code" (M6, mockup 04, D-29): where the code was read from, how many nodes the
// generated code matches by ID, drift items with an action on each side, the last run; for a
// selected node, the tasks it runs with their file and line. Nothing here resolves anything.
import { useMemo, useState } from 'react';
import type { DriftItem, NodeCode } from '../../core/drift/types';
import { modelOf } from '../../core/flow/model';
import { lensView } from '../../core/lens';
import type { RunView } from '../../core/protocol';
import { hostsWord } from '../../core/run/words';
import { scenarioMisses } from '../../core/scenario/view';
import { openHandEdits } from '../../core/view/handEdits';
import { run } from '../actions';
import { send } from '../bus';
import { ago } from '../constants';
import { runDriftAction } from '../driftActions';
import { useUi } from '../store';
import { Fold } from './Fold';
import { HelpLink } from './HelpLink';
import { findingNodes, hoverProps, LensFindingRow, listNamesPlaces } from './LensFinding';
import { LensItemRow } from './LensPanel';
import { ReasonDialog } from './ReasonDialog';

function SyncSource() {
  const sync = useUi((s) => s.sync);
  const scan = sync.scan;
  const git = scan?.git;
  return (
    <div className="afd-sync-source" data-sync-state={sync.state}>
      {git?.commit ? (
        <span>
          <span className="codicon codicon-git-commit" aria-hidden="true" /> git{' '}
          <span className="mono">{git.branch ?? 'detached'}</span> @{' '}
          <span className="mono">{git.commit}</span>
          {git.when ? <span className="muted"> · {ago(git.when)}</span> : null}
        </span>
      ) : scan ? (
        <span className="muted">Not a Git repository: the working tree as it is</span>
      ) : null}
      {git && git.dirty.length > 0 ? (
        <span className="afd-badge tone-warn" title={git.dirty.join('\n')}>
          {git.dirty.length} uncommitted
        </span>
      ) : null}
      {scan ? (
        <span className="muted afd-sync-env">
          {scan.environment} · scanned {ago(scan.at)}
        </span>
      ) : null}
      {sync.state === 'syncing' ? (
        <span className="muted" role="status">
          <span className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />{' '}
          Compiling the code in the environment…
        </span>
      ) : null}
      {sync.state === 'error' ? (
        <span className="afd-catalog-error" role="alert">
          {sync.error}
        </span>
      ) : null}
    </div>
  );
}

function ItemCard({ item }: { item: DriftItem }) {
  const reveal = useUi((s) => s.reveal);
  const [busy, setBusy] = useState(false);
  return (
    <li
      className={`afd-drift-item kind-${item.kind} sev-${item.severity}${item.ignored ? ' ignored' : ''}`}
      data-drift={item.id}
    >
      <div className="afd-drift-head">
        {item.node ? (
          <button type="button" className="link" onClick={() => reveal(item.node as string)}>
            {item.title}
          </button>
        ) : (
          <strong>{item.title}</strong>
        )}
        <span className="muted"> · {item.label}</span>
      </div>
      <p className="afd-drift-detail">{item.detail}</p>
      {item.ignored ? (
        <p className="muted afd-drift-ignored">
          Ignored{item.ignored.by ? ` by ${item.ignored.by}` : ''}: {item.ignored.reason}
        </p>
      ) : null}
      <div className="afd-drift-actions">
        {item.actions.map((a, i) => (
          <button
            key={`${a.label}|${JSON.stringify(a.action)}`}
            type="button"
            className={i === 0 && !item.ignored ? '' : 'secondary'}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await runDriftAction(a.action);
              setBusy(false);
            }}
          >
            {a.label}
          </button>
        ))}
      </div>
    </li>
  );
}

function LastRun({ run: last, nodes }: { run: RunView | null; nodes: NodeCode[] }) {
  // AFD-480: a scenario shown on the canvas is no skeleton run, and its steps may all be fine while
  // it failed: its own result is what counts.
  const scenario = last?.scenario;
  if (scenario)
    return (
      <section className="afd-section" data-last-run-summary="scenario">
        <h3>Last scenario</h3>
        <p>
          <strong>{scenario.name}</strong> ·{' '}
          {scenario.passed
            ? 'passed: every host ended where expected'
            : `failed: ${scenario.error ?? `${hostsWord(scenarioMisses(scenario).length)} ended elsewhere`}`}
          <span className="muted"> · {ago(last.finishedAt ?? last.startedAt)}</span>
        </p>
      </section>
    );
  const s = last?.state === 'done' ? last.summary : undefined;
  if (!s) return null;
  const failed = new Set(s.failures.map((f) => f.node));
  let ok = 0;
  let bad = 0;
  for (const n of nodes) {
    if (failed.has(n.node)) bad++;
    else if (s.nodes[n.node]) ok++;
  }
  return (
    <section className="afd-section" data-last-run-summary>
      <h3>Last {last?.mode === 'check' ? 'skeleton run' : 'run'}</h3>
      <p>
        ok {ok} · failed {bad} · not run {nodes.length - ok - bad}
        <span className="muted"> · {ago(last?.finishedAt ?? last?.startedAt)}</span>
      </p>
    </section>
  );
}

/**
 * AFD-450: generated files edited by hand, first: a save leaves them alone, so the code no longer
 * follows the design there, and nothing on the canvas said so.
 */
function HandEdits() {
  const edits = useUi((s) => s.handEdits);
  const doc = useUi((s) => s.snapshot?.doc);
  const reveal = useUi((s) => s.reveal);
  const setAccept = useUi((s) => s.setAccept);
  if (edits.length === 0) return null;
  const model = doc ? modelOf(doc) : undefined;
  return (
    <section className="afd-section" data-hand-edits={openHandEdits(edits).length}>
      <h3>Edited by hand</h3>
      <ul className="afd-drift-list">
        {edits.map((e) => {
          const steps = e.nodes.filter((id) => model?.nodes.has(id));
          return (
            <li
              key={e.name}
              className={`afd-drift-item afd-hand-edit${e.accepted ? ' ignored' : ''}`}
              data-hand-edit={e.name}
              data-kept={e.accepted ? 'true' : undefined}
              {...hoverProps(steps)}
            >
              <div className="afd-drift-head">
                <strong className="mono">generated/{e.name}</strong>
              </div>
              <p className="afd-drift-detail">
                Saving the flow leaves this file alone, so it no longer follows the design.
              </p>
              {/* AFD-451: kept with a reason: it stops warning and no longer holds a run back. */}
              {e.accepted ? (
                <p className="muted afd-drift-ignored" data-hand-edit-kept>
                  Kept{e.accepted.by ? ` by ${e.accepted.by}` : ''}: {e.accepted.reason}. A run uses
                  the file as it is; an edit to it or to its steps asks again.{' '}
                  <button
                    type="button"
                    className="link"
                    onClick={() =>
                      void run({ kind: 'clearFindingAccept', finding: e.finding as string })
                    }
                  >
                    Reopen
                  </button>
                </p>
              ) : null}
              {steps.length > 0 ? (
                <p className="afd-hand-edit-steps" data-hand-edit-steps>
                  <span className="muted">Holds the code of</span>
                  {steps.map((id) => (
                    <button key={id} type="button" className="link" onClick={() => reveal(id)}>
                      {model?.nodes.get(id)?.node.title ?? id}
                    </button>
                  ))}
                </p>
              ) : null}
              <div className="afd-drift-actions">
                <button
                  type="button"
                  title="What Generate Code would write, against the file as it is"
                  onClick={() => send({ type: 'handEdit', action: 'diff', file: e.name })}
                >
                  Show Changes
                </button>
                <button
                  type="button"
                  className="secondary"
                  title="Write this file again from the flow; the edits made by hand are lost"
                  onClick={() => send({ type: 'handEdit', action: 'overwrite', file: e.name })}
                >
                  Overwrite…
                </button>
                {e.finding && !e.accepted ? (
                  <button
                    type="button"
                    className="secondary"
                    title="Keep the file as edited: it stops warning and a run uses it, until it or its steps change"
                    onClick={() =>
                      setAccept({
                        id: e.finding as string,
                        title: `generated/${e.name} stays as edited by hand`,
                        keep: true,
                      })
                    }
                  >
                    Keep, with Reason…
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * AFD-449: what the environment cannot run as bound (the Code lens's findings and its lists),
 * beside the drift it belongs with. Shown before a sync too: it needs the catalog, not a compile.
 */
function Environment() {
  const doc = useUi((s) => s.snapshot?.doc);
  const facts = useUi((s) => s.lensFacts);
  const run = useUi((s) => s.run);
  const view = useMemo(() => (doc ? lensView('code', doc, facts, run) : null), [doc, facts, run]);
  if (!view || !facts.code) return null;
  const open = view.findings.filter((f) => !f.accepted);
  const places = listNamesPlaces(
    doc,
    view.findings.map((f) => findingNodes(f)),
  );
  const environment = view.stats.find((s) => s.label === 'environment')?.value;
  return (
    <section className="afd-section" data-environment={open.length}>
      <h3>
        Environment
        {environment ? <span className="muted"> · {environment}</span> : null}
      </h3>
      {view.notes.map((n) => (
        <p className="muted" key={n}>
          {n}
        </p>
      ))}
      {view.findings.length > 0 ? (
        <ul className="afd-findings">
          {view.findings.map((f) => (
            <LensFindingRow key={f.id} f={f} places={places} />
          ))}
        </ul>
      ) : facts.code.ready ? (
        <p className="muted">The environment has everything the steps are bound to.</p>
      ) : null}
      {view.sections
        .filter((s) => s.items.length > 0)
        .map((s) => (
          <Fold
            key={s.title}
            id={`environment-${s.title}`}
            summary={`${s.title} · ${s.items.length}`}
          >
            <ul className="afd-lens-items">
              {s.items.map((i) => (
                <LensItemRow key={i.key} item={i} places={places} />
              ))}
            </ul>
          </Fold>
        ))}
    </section>
  );
}

export function DriftPanel() {
  const drift = useUi((s) => s.drift);
  const sync = useUi((s) => s.sync);
  const lastRun = useUi((s) => s.run);
  // AFS-369: a web host compiles nothing: its answer to Re-sync says so, without this line under it.
  const codegen = useUi((s) => s.codegen);
  const [showIgnored, setShowIgnored] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  // Drift first; notes (info: roles without specs, unexpanded includes) do not count as drift.
  const open = drift?.items.filter((i) => !i.ignored && i.severity === 'warning') ?? [];
  const notes = drift?.items.filter((i) => !i.ignored && i.severity === 'info') ?? [];
  const ignored = drift?.items.filter((i) => i.ignored) ?? [];
  return (
    <div className="afd-panel-body" data-drift-panel>
      <div className="afd-panel-head">
        <h2 className="afd-panel-title">
          Design vs code <HelpLink topic="code" about="Code mode" />
        </h2>
        {/* Code mode's own action lives with its panel; the toolbar is the same in every mode (AFD-45). */}
        <button
          type="button"
          disabled={sync.state === 'syncing'}
          onClick={() => send({ type: 'sync' })}
          title="Compile the generated code and the bound roles and playbooks in the environment, and compare them with the design"
        >
          <span
            className={`codicon ${sync.state === 'syncing' ? 'codicon-loading codicon-modifier-spin' : 'codicon-sync'}`}
            aria-hidden="true"
          />{' '}
          {sync.state === 'syncing' ? 'Syncing…' : 'Re-sync from Git'}
        </button>
      </div>
      <SyncSource />
      {!drift && sync.state !== 'syncing' && codegen ? (
        <p className="muted">
          Re-sync to compile the generated code and every bound role and playbook in the
          environment, then compare them with the design.
        </p>
      ) : null}
      <HandEdits />
      <Environment />
      {drift ? (
        <>
          <p className="afd-matched" data-matched={`${drift.matched}/${drift.matchable}`}>
            <strong>
              {drift.matched} / {drift.matchable}
            </strong>{' '}
            nodes matched by ID
          </p>
          <p>
            <strong>{open.length}</strong> drift item{open.length === 1 ? '' : 's'}
          </p>
          <ul className="afd-drift-list">
            {open.map((i) => (
              <ItemCard key={`${i.node}|${i.id}`} item={i} />
            ))}
          </ul>
          {notes.length > 0 ? (
            <section className="afd-section" data-drift-notes={notes.length}>
              <button type="button" className="link" onClick={() => setShowNotes(!showNotes)}>
                {showNotes ? 'Hide' : 'Show'} {notes.length} note{notes.length === 1 ? '' : 's'}
              </button>
              {showNotes ? (
                <ul className="afd-drift-list">
                  {notes.map((i) => (
                    <ItemCard key={`${i.node}|${i.id}`} item={i} />
                  ))}
                </ul>
              ) : null}
            </section>
          ) : null}
          {ignored.length > 0 ? (
            <section className="afd-section">
              <button type="button" className="link" onClick={() => setShowIgnored(!showIgnored)}>
                {showIgnored ? 'Hide' : 'Show'} {ignored.length} ignored
              </button>
              {showIgnored ? (
                <ul className="afd-drift-list">
                  {ignored.map((i) => (
                    <ItemCard key={`${i.node}|${i.id}`} item={i} />
                  ))}
                </ul>
              ) : null}
            </section>
          ) : null}
          <LastRun
            run={lastRun}
            nodes={Object.values(drift.nodes).filter(
              (n) => n.artifact !== 'start' && n.artifact !== 'end',
            )}
          />
        </>
      ) : null}
    </div>
  );
}

/** The Code tab of a node's Details (AFD-43): what it runs, where, and its drift. */
export function NodeCodePanel({ id }: { id: string }) {
  const drift = useUi((s) => s.drift);
  const doc = useUi((s) => s.snapshot?.doc);
  const select = useUi((s) => s.select);
  const node = doc ? modelOf(doc).nodes.get(id)?.node : undefined;
  if (!node) return null;
  const code = drift?.nodes[id];
  const items = drift?.items.filter((i) => i.node === id) ?? [];
  return (
    <div className="afd-panel-body" data-node-code={id}>
      <div className="afd-inspector-head">
        <button type="button" className="link" onClick={() => select({})}>
          <span className="codicon codicon-arrow-left" aria-hidden="true" /> All drift
        </button>
      </div>
      {!code ? (
        <p className="muted">Re-sync to see the code this node runs.</p>
      ) : (
        <>
          <p className="mono">{code.artifact}</p>
          <p>
            {code.matched ? (
              <>
                <span className="codicon codicon-pass" aria-hidden="true" /> Matched by ID in the
                generated code{' '}
                {code.play ? (
                  <button
                    type="button"
                    className="link"
                    onClick={() =>
                      send({ type: 'openCode', path: code.play?.path ?? '', line: code.play?.line })
                    }
                  >
                    open play
                  </button>
                ) : null}
              </>
            ) : (
              <span className="muted">No generated play is tagged with this node.</span>
            )}
          </p>
          {code.missing && code.missing !== 'not scanned' ? (
            <p className="afd-catalog-error">{code.missing}</p>
          ) : null}
          {code.tasks.length > 0 ? (
            <section className="afd-section">
              <h3>
                {code.tasks.length} task{code.tasks.length === 1 ? '' : 's'}
                {code.dynamic > 0 ? (
                  <span className="muted"> · {code.dynamic} dynamic include, not expanded</span>
                ) : null}
              </h3>
              <ul className="afd-code-tasks">
                {code.tasks.map((t, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: tasks are listed in run order.
                  <li key={i} className={t.dynamic ? 'dynamic' : ''}>
                    <span>{t.name || t.action}</span> <span className="muted mono">{t.action}</span>
                    {t.origin ? (
                      <button
                        type="button"
                        className="link mono"
                        onClick={() =>
                          send({
                            type: 'openCode',
                            path: t.origin?.path ?? '',
                            line: t.origin?.line,
                          })
                        }
                      >
                        {t.origin.path.split('/').slice(-2).join('/')}:{t.origin.line}
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}
      {items.length > 0 ? (
        <ul className="afd-drift-list">
          {items.map((i) => (
            <ItemCard key={i.id} item={i} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** "Ignore…" a drift item: a reason is required; the host records the Git user (decision M6-2). */
export function IgnoreDialog() {
  const target = useUi((s) => s.ignore);
  const close = useUi((s) => s.setIgnore);
  if (!target) return null;
  return (
    <ReasonDialog
      id="afd-ignore"
      title="Accept with Reason"
      placeholder="e.g. The role runs it from main"
      submit="Accept"
      target={target}
      record={(reason) =>
        run({ kind: 'ignoreDrift', node: target.node, item: target.item, reason })
      }
      close={() => close(null)}
    >
      <strong>{target.title}</strong> · {target.label}. Code and design stay as they are; the item
      moves to the ignored list. The decision is recorded in the flow with your Git user name.
    </ReasonDialog>
  );
}
