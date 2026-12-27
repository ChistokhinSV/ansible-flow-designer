// Open fail port banner (D-15): count of open fail-type ports not marked open on purpose;
// dismissing hides it until the count changes. AFD-72: it asks what should happen when the step
// fails, with the first fixes as buttons; Next walks the open ports. A flow written by hand without
// IDs (AFD-19) shows Complete IDs here first: the canvas edits after it.
import { useState } from 'react';
import { CURRENT_FORMAT, formatOf, newerFormat, upgradeNotes } from '../../core/flow/migrate';
import { modelOf } from '../../core/flow/model';
import { portMenu } from '../../core/flow/portMenu';
import { run } from '../actions';
import { send } from '../bus';
import { useEditable } from '../editActions';
import { openPortMenuSoon, runPortItem } from '../portActions';
import { useUi } from '../store';
import { bannerCount } from '../viewModel';

/** How the question names the failure, per port. */
const FAILS: Record<string, string> = {
  failed_hosts: 'fails',
  unreachable: 'cannot reach a host',
  timeout: 'runs out of time',
  rejected: 'is rejected',
};

export function Banner() {
  const snapshot = useUi((s) => s.snapshot);
  const dismissedAt = useUi((s) => s.bannerDismissedAt);
  const dismiss = useUi((s) => s.dismissBanner);
  const reveal = useUi((s) => s.reveal);
  const viewer = useUi((s) => s.viewer);
  const past = useUi((s) => s.past);
  const pastShown = useUi((s) => s.embed.pastShown);
  if (!snapshot) return null;
  // AFD-354: the page around the canvas says the commit already: once is enough.
  if (past && pastShown) return null;
  // AFD-320: a past version says whose commit it is; the Changes lens shows what it changed.
  if (past)
    return (
      <div className="afd-banner info" role="status" data-past-banner>
        <span className="codicon codicon-history" aria-hidden="true" />
        <span>
          <strong>{past.hash.slice(0, 7)}</strong> by {past.author}, {past.date.slice(0, 10)}:{' '}
          {past.subject}. The flow as this commit left it, read-only; the Changes lens compares it
          with the version before.
        </span>
      </div>
    );
  // AFD-494: before the viewer's own words: what is shown may not be all the file says.
  const newer = snapshot.doc && !snapshot.stale ? newerFormat(snapshot.doc) : undefined;
  if (newer)
    return (
      <div className="afd-banner error" role="alert" data-newer-format={newer}>
        <span className="codicon codicon-error" aria-hidden="true" />
        <span>
          <strong>Read-only:</strong> this flow uses format {newer}, and this Ansible Flow Designer
          reads formats up to {CURRENT_FORMAT}. The canvas may miss parts of it, and no code is
          generated from it. Update Ansible Flow Designer to work on it.
        </span>
      </div>
    );
  // AFD-270: a viewer cannot fix the file or answer a design question; it is told what it sees.
  if (viewer)
    return snapshot.stale ? (
      <div className="afd-banner error" role="alert" data-read-only-banner>
        <span className="codicon codicon-error" aria-hidden="true" />
        <span>
          The flow file has YAML errors ({snapshot.parseError}). This is its last valid version.
        </span>
      </div>
    ) : null;
  if (snapshot.stale) {
    return (
      <div className="afd-banner error" role="alert" data-read-only-banner>
        <span className="codicon codicon-error" aria-hidden="true" />
        <span>
          <strong>Read-only:</strong> the text has YAML errors ({snapshot.parseError}). This is the
          last valid version; fix the text to edit again.
        </span>
        <button type="button" onClick={() => send({ type: 'openText' })}>
          Open in Text Editor
        </button>
      </div>
    );
  }
  if (snapshot.idGaps) {
    const n = snapshot.idGaps;
    return (
      <div className="afd-banner warning" role="status" data-id-gaps={n}>
        <span className="codicon codicon-edit" aria-hidden="true" />
        <strong>Written by hand:</strong>
        <span className="muted">
          {n} {n === 1 ? 'item needs an ID' : 'items need IDs'} before the canvas can edit this
          flow.
        </span>
        <button type="button" onClick={() => send({ type: 'completeIds' })}>
          Complete IDs
        </button>
      </div>
    );
  }
  return <OpenPortsBanner reveal={reveal} dismiss={dismiss} dismissedAt={dismissedAt} />;
}

function OpenPortsBanner({
  reveal,
  dismiss,
  dismissedAt,
}: {
  reveal: (node: string) => void;
  dismiss: (count: number) => void;
  dismissedAt: number | null;
}) {
  const snapshot = useUi((s) => s.snapshot);
  const editable = useEditable();
  const [at, setAt] = useState(0);
  const count = snapshot ? bannerCount(snapshot.openPorts) : 0;
  if (!snapshot?.doc || count === 0 || dismissedAt === count)
    return <span hidden data-banner-count={count} />;
  const open = snapshot.openPorts[at % count];
  const model = modelOf(snapshot.doc);
  const node = open ? model?.nodes.get(open.node)?.node : undefined;
  const ref = open ? { node: open.node, port: open.port } : undefined;
  const items = ref && model && editable ? (portMenu(model, ref)?.items ?? []) : [];
  // AFD-96 (W5): Stop Flow, the plain answer, among the buttons, not only under Other Choices.
  const patterns = items.filter((i) => i.kind === 'pattern');
  const stop = patterns.find((i) => i.kind === 'pattern' && i.pattern === 'stop');
  const firstTwo = patterns.slice(0, 2);
  const quick = [
    ...firstTwo,
    ...(stop && !firstTwo.includes(stop) ? [stop] : []),
    ...items.filter((i) => i.kind === 'decide'),
  ];
  // The rest of the choices: the port's own menu, beside the port once it is on screen.
  const others = () => ref && openPortMenuSoon(ref);
  // AFD-328: on a narrow canvas the quick answers fold into Other Choices, the port's own menu.
  // AFS-148: the question is read whole; it wraps rather than hide the step's name.
  return (
    <div className="afd-banner warning afd-open-ports" role="status" data-banner-count={count}>
      <span className="codicon codicon-warning" aria-hidden="true" />
      <span
        className="afd-open-ports-question"
        title={`What should happen when "${node?.title ?? open?.node}" ${FAILS[open?.port ?? ''] ?? `takes ${open?.port}`}? Hosts that fail there have nowhere to go, so they fail the run.`}
      >
        <strong>
          {count} open fail port{count === 1 ? '' : 's'}:
        </strong>{' '}
        What should happen when{' '}
        <button type="button" className="link" onClick={() => open && reveal(open.node)}>
          "{node?.title ?? open?.node}"
        </button>{' '}
        {FAILS[open?.port ?? ''] ?? `takes ${open?.port}`}?
      </span>
      {ref
        ? quick.map((item) => (
            <button
              key={item.label}
              type="button"
              className="secondary afd-open-ports-quick"
              title={'hint' in item ? item.hint : undefined}
              onClick={() => void runPortItem(item, ref)}
            >
              {item.label}
            </button>
          ))
        : null}
      {editable ? (
        <button type="button" className="link" onClick={others}>
          Other Choices
        </button>
      ) : null}
      {count > 1 ? (
        <button
          type="button"
          className="link"
          onClick={() => {
            const next = snapshot.openPorts[(at + 1) % count];
            setAt(at + 1);
            if (next) reveal(next.node);
          }}
        >
          Next ({((at + 1) % count) + 1} of {count})
        </button>
      ) : null}
      <button type="button" className="icon" aria-label="Dismiss" onClick={() => dismiss(count)}>
        <span className="codicon codicon-close" aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * A format 1 flow (AFD-49): what Upgrade Flow Format would change, and the button. Shown while the
 * flow can be edited; closing it hides it for this panel. Nothing is upgraded without asking.
 */
export function FormatBanner() {
  const doc = useUi((s) => s.snapshot?.doc);
  const dismissed = useUi((s) => s.formatDismissed);
  const editable = useEditable();
  if (!doc || dismissed || !editable || formatOf(doc) >= CURRENT_FORMAT) return null;
  const notes = upgradeNotes(doc);
  const upgrade = async () => {
    const ack = await run({ kind: 'upgradeFormat' });
    if (ack.ok)
      useUi
        .getState()
        .notify('success', `Upgraded to flow format ${CURRENT_FORMAT}. Undo reverts it.`);
  };
  return (
    <div className="afd-banner info" role="status" data-format-banner={formatOf(doc)}>
      <span className="codicon codicon-arrow-circle-up" aria-hidden="true" />
      <span>
        <strong>Flow format {formatOf(doc)}.</strong>{' '}
        {notes.length
          ? `Upgrading changes: ${notes.join('; ')}.`
          : `Format ${CURRENT_FORMAT} is what newer features use; the design stays as it is.`}{' '}
        One undo step reverts it.
      </span>
      <button type="button" onClick={() => void upgrade()}>
        Upgrade Flow Format
      </button>
      <button
        type="button"
        className="icon"
        aria-label="Hide the format message"
        title="Hide"
        onClick={() => useUi.setState({ formatDismissed: true })}
      >
        <span className="codicon codicon-close" aria-hidden="true" />
      </button>
    </div>
  );
}
