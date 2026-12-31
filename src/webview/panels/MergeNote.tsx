// AFD-283: a merge git left to the designer. Each conflict is a place both sides changed: mine or
// theirs is chosen here, and the file follows at once. Which side is whose is told by the host;
// where git cannot tell, both go by their commits and nothing is chosen yet (AFD-561). Finish takes the file as
// merged (git add). A step with a conflict is shown on the canvas from its line.
import type { MergeSide } from '../../core/flow/merge';
import { sideName } from '../../core/flow/mergeWords';
import type { MergeView } from '../../core/protocol';
import { send } from '../bus';
import { useUi } from '../store';

/** A value as a line can show it: words as they are, anything else as short JSON. */
function shown(v: unknown): string {
  if (v === undefined) return '(none)';
  if (typeof v === 'string') return v.length > 400 ? `${v.slice(0, 399)}…` : v;
  const text = JSON.stringify(v);
  return text.length > 400 ? `${text.slice(0, 399)}…` : text;
}

function Choice({
  merge,
  conflict: c,
  side,
}: {
  merge: MergeView;
  conflict: MergeView['conflicts'][number];
  side: MergeSide;
}) {
  const label = sideName(merge, side);
  const from = merge.names?.[side];
  const chosen = c.chosen === side;
  return (
    <button
      type="button"
      className={chosen ? 'afd-merge-pick chosen' : 'afd-merge-pick'}
      aria-pressed={chosen}
      title={`${label}: ${shown(c[side])}${from ? `\n${from.id}, ${from.says}` : ''}`}
      onClick={() => send({ type: 'mergeChoose', id: c.id, side })}
    >
      {label}: <span className="afd-merge-value">{shown(c[side])}</span>
    </button>
  );
}

export function MergeNote() {
  const merge = useUi((s) => s.merge) as MergeView | null;
  if (!merge) return null;
  const n = merge.conflicts.length;
  const first = merge.mine ?? 'ours';
  const open = merge.conflicts.filter((c) => !c.chosen).length;
  return (
    <section className="afd-merge-note" aria-label="Merge" data-merge-conflicts={n}>
      <strong>Merge:</strong>{' '}
      {n
        ? `${n} place${n === 1 ? '' : 's'} both sides changed. Choose for each; the flow shows the choice at once.`
        : 'Nothing to choose.'}{' '}
      <button
        type="button"
        className="link"
        onClick={() => send({ type: 'mergeFinish' })}
        title="Take the file as merged (git add)"
      >
        Finish merge
      </button>
      {merge.unfinished ? (
        <p className="afd-merge-broken" role="alert">
          The merge is not finished: {merge.unfinished}
        </p>
      ) : null}
      {open && merge.names ? (
        <p className="afd-merge-sides">
          {merge.mine
            ? 'The flow has the value of Theirs until you choose.'
            : `Git does not tell which side is yours, so nothing is chosen. ${merge.names.ours.id}: ${merge.names.ours.says}. ${merge.names.theirs.id}: ${merge.names.theirs.says}. The flow has the value of ${merge.names.ours.id} until you choose.`}
        </p>
      ) : null}
      {merge.missing?.length ? (
        <p className="afd-merge-broken">
          Not in the flow yet, because an earlier version of the merge driver left them out:{' '}
          {merge.missing.join('; ')}. Finish merge asks whether to put them in.
        </p>
      ) : null}
      {merge.broken.length ? (
        <p className="afd-merge-broken">
          The merged flow breaks a rule neither side broke: {merge.broken.join('; ')}
        </p>
      ) : null}
      <ul className="afd-merge-list">
        {merge.conflicts.map((c) => (
          <li key={c.id} data-merge-conflict={c.id}>
            {c.node ? (
              <button
                type="button"
                className="link"
                onClick={() => {
                  const ui = useUi.getState();
                  if (c.node) {
                    ui.reveal(c.node);
                    ui.setHighlight([c.node]);
                  }
                }}
              >
                {c.label}
              </button>
            ) : (
              c.label
            )}{' '}
            <Choice merge={merge} conflict={c} side={first} />{' '}
            <Choice merge={merge} conflict={c} side={first === 'ours' ? 'theirs' : 'ours'} />
          </li>
        ))}
      </ul>
    </section>
  );
}
