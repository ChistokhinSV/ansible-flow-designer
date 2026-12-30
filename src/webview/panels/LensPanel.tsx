import { useEffect, useRef, useState } from 'react';
import { lensWhat } from '../../core/lens/caption';
import { LENSES, type LensItem } from '../../core/lens/types';
import { run } from '../actions';
import { send } from '../bus';
import { useUi } from '../store';
import { useLensCaptioned } from './CanvasCaption';
import { HelpLink } from './HelpLink';
import {
  findingNodes,
  hoverProps,
  LensFindingRow,
  listNamesPlaces,
  nextOpen,
  usePlace,
} from './LensFinding';
import { ReasonDialog } from './ReasonDialog';

/** After the last open finding is fixed, the focus goes to the Findings heading. */
const NONE_LEFT = '#none-left';

const labelOf = (id: string) => LENSES.find((l) => l.id === id)?.label ?? id;

export function LensItemRow({ item, places }: { item: LensItem; places: boolean }) {
  const reveal = useUi((s) => s.reveal);
  const one = item.nodes.length === 1 ? item.nodes[0] : undefined;
  // AFD-87: a row names its step's subflow (round 1: P19); AFD-91: on every level alike.
  const place = usePlace(item.nodes, places);
  return (
    <li
      className={`afd-lens-item${item.tone ? ` tone-${item.tone}` : ''}`}
      data-lens-item={item.key}
      {...hoverProps(item.nodes)}
    >
      <button
        type="button"
        className="afd-lens-item-button"
        disabled={!one}
        onClick={() => one && reveal(one)}
        title={one ? 'Show the node' : `${item.nodes.length} nodes`}
      >
        <span className="afd-lens-item-label mono">{item.label}</span>
        {item.value !== undefined ? (
          <span className="afd-lens-item-value">{item.value}</span>
        ) : null}
        {item.detail ? <span className="afd-lens-item-detail muted">{item.detail}</span> : null}
        {place ? (
          <span className="afd-lens-item-detail muted" data-finding-place>
            {place}
          </span>
        ) : null}
      </button>
    </li>
  );
}

/** The Changes lens's base (AFD-57): HEAD, another branch or a commit that touched the flow. */
function ComparePick() {
  const compare = useUi((s) => s.lensFacts.compare);
  if (!compare) return <p className="muted">Reading the versions of this flow…</p>;
  return (
    <div className="afd-lens-source">
      <label htmlFor="afd-compare-ref">Compare with</label>
      <select
        id="afd-compare-ref"
        value={compare.ref}
        disabled={compare.refs.length === 0}
        onChange={(e) => send({ type: 'compareWith', ref: e.target.value })}
      >
        {compare.refs.length === 0 ? <option value={compare.ref}>{compare.label}</option> : null}
        {compare.refs.map((r) => (
          <option key={r.ref} value={r.ref}>
            {r.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Left panel while a lens is on: what the lens counts, row by row. */
export function LensBrowser() {
  const view = useUi((s) => s.lensView);
  const lens = useUi((s) => s.lens);
  const inv = useUi((s) => s.lensFacts.inventory);
  const doc = useUi((s) => s.snapshot?.doc);
  const compare = useUi((s) => s.lensFacts.compare);
  const captioned = useLensCaptioned();
  if (!view || !lens) return null;
  const inventory = lens === 'inventory' || lens === 'access';
  return (
    <section className="afd-panel-body afd-lens-browser" aria-label={`${labelOf(lens)} lens`}>
      <h2 className="afd-panel-title">
        {labelOf(lens)} <HelpLink topic="lenses" about="lenses" />
      </h2>
      {/* AFD-83: what the lens shows on each step, before its rows, unless the canvas says it. */}
      {captioned ? null : (
        <p className="muted" data-lens-what>
          {lensWhat(lens, compare)}.
        </p>
      )}
      {inventory ? (
        <div className="afd-lens-source">
          <p className="muted">
            {inv?.facts
              ? `${inv.facts.sources.join(', ')} · ${inv.facts.total} hosts`
              : inv?.state === 'loading'
                ? 'Reading the inventory…'
                : 'Inventory not read'}
          </p>
          <p>
            Targets: <span className="mono">{inv?.targets || 'not set'}</span>{' '}
            <button type="button" className="link" onClick={() => send({ type: 'setTargets' })}>
              Set Targets…
            </button>
          </p>
        </div>
      ) : null}
      {lens === 'changes' ? <ComparePick /> : null}
      {view.notes.length > 0 && lens === 'changes' ? (
        <p className="muted" data-compare-note>
          {view.notes.join(' ')}
        </p>
      ) : null}
      {view.sections.map((s) => {
        const places = listNamesPlaces(
          doc,
          s.items.map((i) => i.nodes),
        );
        return (
          <section key={s.title} className="afd-section">
            <h3>{s.title}</h3>
            {s.items.length === 0 ? (
              <p className="muted">{s.empty}</p>
            ) : (
              <ul className="afd-lens-items">
                {s.items.map((i) => (
                  <LensItemRow key={i.key} item={i} places={places} />
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </section>
  );
}

/** Right panel with nothing selected while a lens is on: summary and findings. */
export function LensPanel() {
  const view = useUi((s) => s.lensView);
  const lens = useUi((s) => s.lens);
  // AFD-87: after a fix, the next open finding gets the focus (and so the light on the canvas);
  // with none left, the Findings heading does.
  const [next, setNext] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const doc = useUi((s) => s.snapshot?.doc);
  useEffect(() => {
    if (!next) return;
    setNext(null);
    const row = [...document.querySelectorAll<HTMLElement>('[data-finding]')].find(
      (el) => el.dataset.finding === next,
    );
    (row?.querySelector<HTMLElement>('button') ?? heading.current)?.focus();
  }, [next]);
  if (!view || !lens) return null;
  const open = view.findings.filter((f) => !f.accepted).length;
  const places = listNamesPlaces(doc, view.findings.map(findingNodes));
  return (
    <div className="afd-panel-body" data-lens-panel={lens}>
      <h2 className="afd-panel-title">
        {labelOf(lens)} lens
        <button
          type="button"
          className="secondary afd-lens-refresh"
          title="Read the facts again"
          onClick={() => send({ type: 'lens', lens, refresh: true })}
        >
          <span className="codicon codicon-refresh" aria-hidden="true" />
        </button>
      </h2>
      {view.stats.length > 0 ? (
        <dl className="afd-lens-stats">
          {view.stats.map((s) => (
            <div key={s.label}>
              <dd>{s.value}</dd>
              <dt>{s.label}</dt>
            </div>
          ))}
        </dl>
      ) : null}
      {view.notes.map((n) => (
        <p key={n} className="muted afd-lens-note">
          {n}
        </p>
      ))}
      <section className="afd-section">
        <h3 ref={heading} tabIndex={-1}>
          Findings {open > 0 ? `(${open})` : ''}
        </h3>
        {view.findings.length === 0 ? (
          <p className="muted">Nothing to report for this lens.</p>
        ) : (
          <ul className="afd-findings">
            {view.findings.map((f) => (
              <LensFindingRow
                key={f.id}
                f={f}
                places={places}
                onFixed={(done) => setNext(nextOpen(view.findings, done.id)?.id ?? NONE_LEFT)}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

/** "Accept with Reason…": the reason is required and stored with the Git author (M8-4). */
export function AcceptDialog() {
  const target = useUi((s) => s.accept);
  const close = useUi((s) => s.setAccept);
  if (!target) return null;
  return (
    <ReasonDialog
      id="afd-accept"
      title={target.keep ? 'Keep, with Reason' : 'Accept with Reason'}
      placeholder={
        target.keep
          ? 'e.g. A vendor workaround until the role handles it'
          : 'e.g. The spines must drain while the edge switch reboots'
      }
      submit={target.keep ? 'Keep' : 'Accept'}
      target={target}
      record={(reason) =>
        target.check && target.node
          ? run({ kind: 'acceptCheck', node: target.node, ...target.check, reason })
          : run({ kind: 'acceptFinding', finding: target.id, node: target.node, reason })
      }
      close={() => close(null)}
    >
      <strong>{target.title}</strong>.{' '}
      {target.keep
        ? 'Saving leaves the file alone without a warning and a run uses it, until the file or its steps change; the decision is recorded in the flow with your Git user name.'
        : target.check
          ? 'The problem stops showing for this node; the decision is recorded in the flow with your Git user name.'
          : 'The finding stays visible as expected; the decision is recorded in the flow with your Git user name.'}
    </ReasonDialog>
  );
}
