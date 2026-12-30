// Node on the canvas: a cheap shell with ports, plus a memoized body (07 §6). Semantic zoom
// (D-19): below zoom 0.45 the body collapses to the title only ("far"); at default zoom it shows
// its status and what it runs (AFD-42), or the active lens's two chips (M8); from zoom 1.4 the box
// lists summary rows. A selected node's Details are docked on the right (AFD-43), not on the canvas.
// Ports follow D-14: every port of the type is rendered (so wires can reach them and positions stay
// fixed), but at rest only connected, open-fail and open-on-purpose ports show; hover, selection,
// an open port menu or a wire being dragged reveal the rest with labels (CSS in styles/).

import {
  Handle,
  type Node,
  type NodeProps,
  Position,
  type ReactFlowState,
  useStore,
  useUpdateNodeInternals,
} from '@xyflow/react';
import {
  type CSSProperties,
  Fragment,
  type KeyboardEvent,
  type MouseEvent,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { pausableNode } from '../../core/flow/canvasMenu';
import { purposeOf } from '../../core/flow/format';
import { modelOf } from '../../core/flow/model';
import { mainOutputs, type PortSide } from '../../core/flow/ports';
import { sharedAround } from '../../core/flow/refs';
import type { FlowNode, NodeStatus, NodeType, Ulid } from '../../core/flow/types';
import { summaryRows } from '../../core/lens';
import { codeMark } from '../../core/lens/code';
import type { Snapshot } from '../../core/protocol';
import { pointDot, pointWords } from '../../core/run/debug';
import { stepTime } from '../../core/run/view';
import { codeState } from '../../core/view/codeState';
import { shownOn } from '../../core/view/find';
import { handEditOf } from '../../core/view/handEdits';
import { subLine, subLineTitle } from '../../core/view/nodeFace';
import { changeWords } from '../../core/view/outsideChanges';
import { portHint } from '../../core/view/portHints';
import { type ProblemBadge, problemBadges } from '../../core/view/problemBadges';
import { gapWords, hasGap, type StatusGap, shownStatus } from '../../core/view/statusGap';
import { run } from '../actions';
import { STATE_LABEL } from '../constants';
import { takesEdits } from '../editActions';
import { hostMarkOf } from '../hostHooks';
import { stepKeysLine } from '../panels/StepBar';
import { useStatusGap } from '../paramGaps';
import { addNextNode } from '../portActions';
import { hasPreview } from '../preview';
import { togglePausePoint } from '../runActions';
import { approvalOf } from '../runApproval';
import { useUi } from '../store';
import { saveTyped, useSaveOnLeave } from '../typed';
import type { NodeView, PortView } from '../viewModel';
import { StatusIcon } from './StatusIcon';

/** `role` (AFD-243): a subflow expanded in place (`frame`), or a step drawn inside one (`inner`). */
export type FlowNodeData = { view: NodeView; role?: 'inner' | 'frame' };
export type FlowRFNode = Node<FlowNodeData, 'flow'>;

const SIDE: Record<PortSide, Position> = {
  top: Position.Top,
  bottom: Position.Bottom,
  left: Position.Left,
  right: Position.Right,
};

const farSelector = (s: ReactFlowState) => s.transform[2] < 0.45;
/** D-19 "near": from this zoom the node box lists summary rows. */
export const NEAR_ZOOM = 1.4;
const nearSelector = (s: ReactFlowState) => s.transform[2] >= NEAR_ZOOM;
/** Fork and merge nodes are drawn as bars with their title only (AFD-42). */
const BAR: ReadonlySet<string> = new Set(['parallel', 'join']);

/** Window point next to a port where its menu opens. */
export function menuAnchor(el: Element, side: PortSide): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  if (side === 'left') return { x: r.left - 8, y: r.top - 8 };
  if (side === 'bottom') return { x: r.left - 8, y: r.bottom + 8 };
  return { x: r.right + 8, y: r.top - 8 };
}

/**
 * A port. On the selected node its ports are tab stops (AFD-47): Enter or Space opens the port's
 * menu, as a click does; on other nodes they stay out of the Tab order, so Tab walks nodes.
 */
function PortHandle({
  nodeId,
  type,
  port,
  focusable,
  preview,
  readOnly,
}: {
  nodeId: string;
  type: NodeType;
  port: PortView;
  /** AFD-243: a step drawn inside an expanded subflow: its ports are shown, not used. */
  readOnly?: boolean;
  focusable: boolean;
  /** The step has a preview card, which comes back once the pointer leaves the port. */
  preview: boolean;
}) {
  const openPortMenu = useUi((s) => s.openPortMenu);
  const along = `${Math.round(port.offset * 100)}%`;
  const style = port.side === 'top' || port.side === 'bottom' ? { left: along } : { top: along };
  const isOutput = port.direction === 'out';
  // Code and Run modes read the graph; wiring and port menus belong to Design (AFD-45).
  const locked = useUi((s) => s.mode !== 'design') || readOnly === true;
  const open = (el: HTMLDivElement) => {
    // While picking a target, the click belongs to the node (FlowCanvas onNodeClick).
    if (useUi.getState().pick || locked) return;
    openPortMenu({ ref: { node: nodeId, port: port.name }, ...menuAnchor(el, port.side) });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    // Not the node's own Enter (select, Details) nor React Flow's.
    e.preventDefault();
    e.stopPropagation();
    open(e.currentTarget);
  };
  return (
    <Handle
      id={port.name}
      type={isOutput ? 'source' : 'target'}
      position={SIDE[port.side]}
      isConnectable={!locked}
      // One edge per output port (03): a wired output cannot start another wire.
      isConnectableStart={isOutput && port.state !== 'connected'}
      isConnectableEnd={!isOutput}
      className={[
        'afd-port',
        `state-${port.state}`,
        `tone-${port.tone}`,
        `side-${port.side}`,
        port.optional ? 'optional' : '',
        port.rest ? 'rest' : 'reveal',
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
      data-port={port.name}
      data-port-state={port.state}
      data-rest={port.rest ? 'true' : undefined}
      title={[port.name, portHint(port.name, type), STATE_LABEL[port.state], 'click for options']
        .filter(Boolean)
        .join(' · ')}
      aria-label={`Port ${port.name}, ${STATE_LABEL[port.state]}`}
      role="button"
      aria-haspopup={locked ? undefined : 'menu'}
      aria-disabled={locked || undefined}
      tabIndex={focusable && !locked ? 0 : -1}
      onClick={(e: MouseEvent<HTMLDivElement>) => open(e.currentTarget)}
      onKeyDown={onKeyDown}
      // AFD-96 (S1): the card would cover the port's label; it waits until the pointer is back on
      // the step's body.
      onPointerEnter={() => useUi.getState().portHover(true)}
      onPointerLeave={(e) => {
        const ui = useUi.getState();
        ui.portHover(false);
        const box = (e.currentTarget as Element)
          .closest('.react-flow__node')
          ?.getBoundingClientRect();
        if (preview && box)
          ui.hoverNode(nodeId, {
            left: box.left,
            right: box.right,
            top: box.top,
            bottom: box.bottom,
          });
      }}
    >
      <span className="afd-port-label" aria-hidden="true">
        {port.name}
      </span>
    </Handle>
  );
}

/**
 * AFD-231: Add Next Node in one click, beside the open output the flow goes on from. Always shown
 * there (not on hover only), so a path that stops says where it continues. The port keeps its own
 * menu (Connect to Done, Connect to Another Node…).
 */
function PortPlus({
  nodeId,
  port,
  focusable,
}: {
  nodeId: string;
  port: PortView;
  focusable: boolean;
}) {
  const along = `${Math.round(port.offset * 100)}%`;
  return (
    <button
      type="button"
      className={`afd-plus afd-port-plus side-${port.side} nodrag nopan`}
      style={
        port.side === 'bottom'
          ? { left: along }
          : // AFD-328: the stem reaches past the port's label (6 px a letter, as labelBox counts).
            ({ top: along, '--afd-stem': `${[...port.name].length * 6 + 18}px` } as CSSProperties)
      }
      title={`Add Next Node from ${port.name}`}
      aria-label={`Add Next Node from ${port.name}`}
      data-port-plus={port.name}
      tabIndex={focusable ? 0 : -1}
      onPointerEnter={() => useUi.getState().portHover(true)}
      onPointerLeave={() => useUi.getState().portHover(false)}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // Enter and Space press the button; not the node's own Enter.
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
      }}
      onClick={(e) => {
        e.stopPropagation();
        addNextNode({ node: nodeId, port: port.name });
      }}
    >
      <span className="codicon codicon-add" aria-hidden="true" />
    </button>
  );
}

// AFD-236: the badges of one snapshot, worked out once for all its nodes.
let badged: { snapshot: Snapshot; badges: Map<string, ProblemBadge> } | undefined;
function badgeOf(snapshot: Snapshot | null, id: string): ProblemBadge | undefined {
  if (!snapshot?.doc) return undefined;
  if (badged?.snapshot !== snapshot)
    badged = { snapshot, badges: problemBadges(modelOf(snapshot.doc), snapshot.findings) };
  return badged?.badges.get(id);
}

/**
 * AFD-236: the node's errors and warnings, as a count in its corner. A click goes to the Details
 * tab of the first one; on a subflow whose problems are all inside, it opens the subflow.
 */
function ProblemMark({ node, badge }: { node: FlowNode; badge: ProblemBadge }) {
  const own = badge.errors + badge.warnings;
  const count = own + badge.inside;
  const what = `${count} problem${count === 1 ? '' : 's'}`;
  return (
    <button
      type="button"
      className={`afd-node-problem tone-${badge.severity} nodrag nopan`}
      data-node-problem={badge.severity}
      title={`${badge.title}\n${own > 0 ? 'Click for the details' : 'Click to open the subflow'}`}
      aria-label={`${what}: ${own > 0 ? 'show in Details' : 'open the subflow'}`}
      tabIndex={-1}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        const ui = useUi.getState();
        if (own > 0) ui.openDetails(node.id, badge.tab ?? 'general');
        else ui.setLevel(node.id);
      }}
    >
      <span
        className={`codicon codicon-${badge.severity === 'error' ? 'error' : 'warning'}`}
        aria-hidden="true"
      />
      {count > 1 ? count : null}
    </button>
  );
}

/** The id of the handle a frame's port has on its inside (AFD-243). */
export const innerHandle = (port: string) => `__inner:${port}`;

// As the boundary frame of an open subflow (BoundaryFrame): the handles sit on the frame's edges
// and face inward, so the entry leaves `in` into the frame and exits arrive from inside it.
const FACING: Record<PortSide, Position> = {
  top: Position.Bottom,
  bottom: Position.Top,
  right: Position.Left,
  left: Position.Right,
};
const ON_EDGE: Record<PortSide, Record<string, string | number>> = {
  top: { top: 0, bottom: 'auto', transform: 'translate(-50%, -50%)' },
  bottom: { top: 'auto', bottom: 0, transform: 'translate(-50%, 50%)' },
  right: { left: 'auto', right: 0, transform: 'translate(50%, -50%)' },
  left: { left: 0, right: 'auto', transform: 'translate(-50%, -50%)' },
};

/**
 * AFD-243: a subflow expanded in place joins its inner wires to its own ports: the entry wire
 * starts inside its `in`, and each exit ends inside the port it leaves through. These handles
 * lie under the node's ports and are only where those wires attach.
 */
function InnerHandles({ ports }: { ports: PortView[] }) {
  return (
    <>
      {ports.map((p) => {
        const along = `${Math.round(p.offset * 100)}%`;
        const across = p.side === 'top' || p.side === 'bottom' ? { left: along } : { top: along };
        return (
          <Handle
            key={p.name}
            id={innerHandle(p.name)}
            type={p.direction === 'in' ? 'source' : 'target'}
            position={FACING[p.side]}
            isConnectable={false}
            className="afd-inner-handle"
            style={{ ...ON_EDGE[p.side], ...across }}
            aria-hidden="true"
          />
        );
      })}
    </>
  );
}

/** The node's title; edited in place while it is being renamed (AFD-237). */
function Title({ node }: { node: FlowNode }) {
  const renaming = useUi((s) => s.renaming === node.id);
  return renaming ? (
    <TitleInput node={node} />
  ) : (
    <span className="afd-node-title">{node.title}</span>
  );
}

/** Enter or leaving the field saves, Esc gives up; an empty or unchanged title changes nothing. */
function TitleInput({ node }: { node: FlowNode }) {
  const [value, setValue] = useState(node.title);
  const [was] = useState(node.title);
  const field = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (useUi.getState().renaming === node.id) useUi.getState().setRenaming(null);
    const title = value.trim();
    if (save && title)
      saveTyped(
        { panel: `details:${node.id}`, owner: node.id, field: 'Title' },
        { typed: title, was, now: node.title },
        () => void run({ kind: 'updateNode', id: node.id, patch: { title } }),
      );
    // Back to the node, so the keys that follow are the canvas's again.
    field.current?.closest<HTMLElement>('.react-flow__node')?.focus();
  };
  useSaveOnLeave(node.id, () => finish(true));
  return (
    <input
      ref={field}
      className="afd-node-title afd-node-title-input nodrag nopan nokey"
      aria-label="Node title"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') finish(false);
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    />
  );
}

/** Implementation mode (mockup 04): what the node runs and how it stands against the code. */
function CodeLines({
  node,
  brief,
}: {
  node: FlowNode;
  /** One line: the state, with what the step runs in its tooltip (a lens's chips come under). */
  brief?: boolean;
}) {
  const code = useUi((s) => s.drift?.nodes[node.id]);
  const issue = useUi((s) =>
    s.drift?.items.find((i) => i.node === node.id && !i.ignored && i.severity === 'warning'),
  );
  const ran = useUi((s) => (s.run?.state === 'done' ? s.run.summary : undefined));
  // AFD-449: what the Code lens showed: the version, and where the environment lacks the binding.
  const mark = codeMark(
    useUi((s) => s.lensFacts.code),
    node.id,
  );
  // AFD-450: the file this step's play is in was edited by hand; it comes before the environment.
  const edited = useUi((s) => handEditOf(s.handEdits, node.id)?.name);
  const keptEdit = useUi((s) => !!handEditOf(s.handEdits, node.id)?.accepted);
  if (!code) return <div className="afd-node-sub muted">not synced</div>;
  const { count, state, tone } = codeState(node, code, issue, ran);
  const artifact = `${code.artifact}${mark.version ? ` ${mark.version}` : ''}`;
  const problem = edited ? (
    <span
      className={`afd-chip afd-code-problem tone-${keptEdit ? 'muted' : 'warn'}`}
      data-hand-edited={edited}
      title={`generated/${edited} was edited by hand${keptEdit ? ' and is kept with a reason' : ''}: saving the flow leaves it alone`}
    >
      {keptEdit ? 'hand edit kept' : 'edited by hand'}
    </span>
  ) : mark.problem ? (
    <span className="afd-chip afd-code-problem tone-warn" data-code-problem title={mark.why}>
      {mark.problem}
    </span>
  ) : null;
  if (brief)
    return (
      <div className="afd-node-code-row">
        <div className={`afd-node-code tone-${tone}`} data-code-state={state} title={artifact}>
          {count ? `${count} · ${state}` : state}
        </div>
        {problem}
      </div>
    );
  return (
    <>
      {/* The name shortens before the version does: the version is what the lens added. */}
      <div className="afd-node-sub mono afd-node-artifact" title={artifact}>
        <span className="afd-node-artifact-name">{code.artifact}</span>
        {mark.version ? (
          <span className="afd-node-artifact-version" data-code-version>
            {mark.version}
          </span>
        ) : null}
      </div>
      <div className="afd-node-code-row">
        <div className={`afd-node-code tone-${tone}`} data-code-state={state}>
          {count ? `${count} · ${state}` : state}
        </div>
        {problem}
      </div>
    </>
  );
}

/**
 * AFD-346: how many hosts a step-by-step run has waiting before this node (the step, or the
 * subflow on this level that holds it); undefined when it waits elsewhere or not at all.
 */
function usePausedHere(id: Ulid): number | undefined {
  return useUi((s) => {
    const paused = s.mode === 'run' && s.run?.state === 'running' ? s.run.step?.paused : undefined;
    const doc = s.snapshot?.doc;
    if (!paused || !doc) return undefined;
    if (paused.node === id) return paused.hosts.length;
    return shownOn(modelOf(doc), [paused.node], s.level).includes(id)
      ? paused.hosts.length
      : undefined;
  });
}

/**
 * AFS-205: whether a stopped run stopped inside this node (a subflow on the level shown that holds
 * the step it stopped at).
 */
function useStoppedInside(id: Ulid): boolean {
  return useUi((s) => {
    const at = s.mode === 'run' && s.run?.state !== 'running' ? s.run?.stoppedAt : undefined;
    const doc = s.snapshot?.doc;
    if (!at || at === id || !doc) return false;
    return shownOn(modelOf(doc), [at], s.level).includes(id);
  });
}

/** "1 host failed", "2 hosts unreachable", "1 host failed, 1 unreachable" from "failed/unreachable". */
function failureWords(counts: string): string {
  const [failed = 0, unreachable = 0] = counts.split('/').map(Number);
  const hosts = (n: number) => `${n} host${n === 1 ? '' : 's'}`;
  if (unreachable === 0) return `${hosts(failed)} failed`;
  if (failed === 0) return `${hosts(unreachable)} unreachable`;
  return `${hosts(failed)} failed, ${unreachable} unreachable`;
}

/** Run mode (04 §10): how many hosts the node handled, how many failed, how long it took. */
function RunLine({ node }: { node: FlowNode }) {
  const r = useUi((s) => s.runNodes?.[node.id]);
  const running = useUi((s) => s.run?.state === 'running');
  // An approval (AFD-11, AFD-273): its decision, and how many hosts it decided for.
  const shown = useUi((s) => s.run);
  // AFS-147: the step a run was stopped in (an approval it waited at too): stopped, whatever it
  // had done; the steps after it read "not reached".
  const paused = usePausedHere(node.id);
  // AFS-205: a subflow on this level stopped inside reads stopped, not "not reached".
  const stoppedInside = useStoppedInside(node.id);
  const passedOver = shown?.summary?.passedOver?.[node.id];
  // ADR-0040 §7 (AFD-372): a failure pause: how many hosts failed the step it waits after.
  // AFD-380: an unreachable host reads unreachable, as in the failure bar, not failed.
  const failedHere = useUi((s) => {
    const p = s.run?.state === 'running' ? s.run.step?.paused : undefined;
    if (p?.kind !== 'failure' || p.node !== node.id) return undefined;
    const list = p.failed ?? [];
    const unreachable = list.filter((f) => f.unreachable).length;
    // AFS-359 (R1E4-8): the pause's hosts include the failed ones; only the others wait.
    const failedNames = new Set(list.map((f) => f.host));
    const waiting = p.hosts.filter((h) => !failedNames.has(h)).length;
    return `${list.length - unreachable}/${unreachable}/${waiting}`;
  });
  if (failedHere !== undefined) {
    // AFD-404: no waiting count when no other host waits ("1 host failed · paused · 1 waiting"
    // said the one host twice).
    const waiting = Number(failedHere.split('/')[2]);
    return (
      <div className="afd-node-run tone-warn" data-run-state="failure-paused">
        {failureWords(failedHere)} · paused
        {waiting > 0 ? ` · ${waiting} waiting` : ''}
      </div>
    );
  }
  // AFD-346: the step a step-by-step run waits before, with the hosts waiting there.
  if (paused !== undefined)
    return (
      <div className="afd-node-run tone-running" data-run-state="paused">
        paused here · {paused} host{paused === 1 ? '' : 's'} waiting
      </div>
    );
  // AFD-346: a step-by-step run stopped at a step boundary: its hosts stopped before this step.
  const before = shown?.step?.stopped?.node === node.id ? shown.step.stopped.hosts.length : 0;
  if (shown && shown.state !== 'running' && (shown.stoppedAt === node.id || stoppedInside))
    return (
      <div className="afd-node-run tone-warn" data-run-state="stopped">
        {/* AFD-378: stopped at a failure pause, the hosts ran the step and failed it. AFD-391:
            those that could not be reached read unreachable, as at the pause. */}
        {r && r.failed > 0
          ? `${failureWords(`${r.failed - (r.unreachable ?? 0)}/${r.unreachable ?? 0}`)} · stopped`
          : before
            ? `stopped ${shown?.step?.stopped?.after ? 'after' : 'before'} · ${before} host${before === 1 ? '' : 's'}`
            : r && r.hosts > 0
              ? `stopped · ${r.hosts} host${r.hosts === 1 ? '' : 's'}`
              : // AFD-418: a step stopped in its first task: it ran, it was not just "not reached".
                node.type === 'approval' || stoppedInside
                ? 'stopped'
                : 'stopped while running'}
      </div>
    );
  const approval = approvalOf(shown, node.id);
  if (approval) {
    const hosts = r && r.state !== 'idle' ? ` · ${r.hosts} host${r.hosts === 1 ? '' : 's'}` : '';
    const tone = approval.status === 'approved' ? 'ok' : 'warn';
    return (
      <div className={`afd-node-run tone-${tone}`} data-approval={approval.label}>
        {approval.status === 'waiting' ? 'waiting for approval' : approval.label}
        {hosts}
      </div>
    );
  }
  // AFD-353: a step the live run has not got to (it may wait at an approval) is not reached yet;
  // "waiting" read as if the step itself waited.
  if (!r)
    return (
      <div className="afd-node-run tone-neutral">{running ? 'not reached yet' : 'no run'}</div>
    );
  if (r.state === 'idle')
    return (
      <div className="afd-node-run tone-neutral" data-run-state="idle">
        {running ? 'not reached yet' : 'not reached'}
      </div>
    );
  // AFD-81: the step a live run is in (a subflow: a step inside it), with what has happened so far.
  if (r.state === 'running') {
    const so = [r.hosts > 0 ? `${r.hosts} host${r.hosts === 1 ? '' : 's'}` : ''];
    // AFD-391: of the failed hosts, those that could not be reached are counted apart.
    const out = r.unreachable ?? 0;
    if (r.failed - out > 0) so.push(`${r.failed - out} failed`);
    if (out > 0) so.push(`${out} unreachable`);
    return (
      <div className="afd-node-run tone-running" data-run-state="running">
        {['running…', ...so.filter(Boolean)].join(' · ')}
      </div>
    );
  }
  if (passedOver)
    return (
      <div className="afd-node-run tone-neutral" title={passedOver}>
        passed over · {r.hosts} host{r.hosts === 1 ? '' : 's'}
      </div>
    );
  const parts = [`${r.hosts} host${r.hosts === 1 ? '' : 's'}`];
  // AFD-379: of the failed hosts, those that could not be reached are counted apart.
  const unreachable = r.unreachable ?? 0;
  if (r.failed - unreachable > 0) parts.push(`${r.failed - unreachable} failed`);
  if (unreachable > 0) parts.push(`${unreachable} unreachable`);
  // AFS-205: without the time a step-by-step run waited before it ("ran 1 s, waited 31 s").
  if (r.seconds !== undefined) parts.push(stepTime(r));
  const tone = r.state === 'ok' ? 'ok' : 'warn';
  return (
    <div className={`afd-node-run tone-${tone}`} data-run-state={r.state}>
      {parts.join(' · ')}
    </div>
  );
}

/** The active lens's chips for a node (D-18, D-19: two at most). */
function LensChips({ id }: { id: Ulid }) {
  const lens = useUi((s) => s.lens);
  const chips = useUi((s) => s.lensView?.chips[id]);
  if (!lens) return null;
  return (
    <div
      className={`afd-chips afd-lens-chips lens-${lens}`}
      data-lens-chips={(chips ?? []).map((c) => c.text).join('|')}
    >
      {(chips ?? []).map((c) => (
        <span
          key={c.text}
          className={`afd-chip afd-lens-chip${c.tone ? ` tone-${c.tone}` : ''}`}
          title={c.title}
        >
          {c.text}
        </span>
      ))}
    </div>
  );
}

function useSummary(node: FlowNode) {
  const doc = useUi((s) => s.snapshot?.doc);
  const facts = useUi((s) => s.lensFacts);
  const run = useUi((s) => s.run);
  return useMemo(() => (doc ? summaryRows(doc, node, facts, run) : []), [doc, node, facts, run]);
}

function SummaryRows({
  node,
  max,
  className,
}: {
  node: FlowNode;
  max?: number;
  className: string;
}) {
  const rows = useSummary(node);
  if (rows.length === 0) return null;
  return (
    <dl className={className}>
      {rows.slice(0, max).map((r) => (
        <Fragment key={r.label}>
          <dt>{r.label}</dt>
          <dd title={r.value}>{r.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/**
 * AFD-328: the status mark, or, on an implemented step whose module lacks a required parameter, a
 * warning that says which: the step would not run as it is.
 */
function StatusMark({
  status,
  gap,
  hurt = false,
}: {
  status: NodeStatus;
  gap: StatusGap;
  /** AFS-147: the run shown failed hosts here: the status mark is not a green check beside it. */
  hurt?: boolean;
}) {
  if (!hasGap(gap) || (status !== 'implemented' && status !== 'tested'))
    return <StatusIcon status={status} hurt={hurt} />;
  const words = `${gapWords(gap)}: the step does not run until this is fixed`;
  return (
    <span
      className="afd-status-icon codicon codicon-warning afd-params-missing"
      role="img"
      // AFD-334: not "implemented" while it would not run.
      aria-label={`Status: ${shownStatus(status, gap)}, ${gapWords(gap).toLowerCase()}`}
      title={words}
      data-params-missing={gap.params.join(',') || undefined}
      data-role-missing={gap.role}
    />
  );
}

/**
 * AFS-208: in a run, a step's authoring status is no result: a green check on a step waiting for
 * approval, or a dot on a step that only printed TODO, read as how it went. A step without code
 * says so in words; a step whose code lacks a parameter keeps its warning; others show no mark.
 */
const NO_GAP: StatusGap = { params: [] };

function RunStatusMark({
  node,
  status,
  gap,
}: {
  node: FlowNode;
  status: NodeStatus;
  gap: StatusGap;
}) {
  if (hasGap(gap) && (status === 'implemented' || status === 'tested'))
    return <StatusMark status={status} gap={gap} />;
  if (node.type !== 'task' || node.impl?.ref) return null;
  return (
    <span
      className="afd-chip afd-run-todo"
      data-run-todo
      title="This step has no code yet: in a run it prints TODO and changes nothing"
    >
      TODO
    </span>
  );
}

const NodeBody = memo(function NodeBody({
  node,
  near,
  gap,
}: {
  node: FlowNode;
  near: boolean;
  gap: StatusGap;
}) {
  const implementation = useUi((s) => s.mode === 'code');
  const runMode = useUi((s) => s.mode === 'run');
  const lens = useUi((s) => s.lens);
  const ranState = useUi((s) => (s.mode === 'run' ? s.runNodes?.[node.id]?.state : undefined));
  const hurt = ranState === 'warn' || ranState === 'failed';
  // AFS-148: a step the run did not reach shows no status mark: a check beside "not reached" read
  // as a step that went well.
  const unreached = useUi(
    (s) =>
      s.mode === 'run' && s.run?.state !== 'running' && s.runNodes?.[node.id]?.state === 'idle',
  );
  if (node.type === 'start' || node.type === 'end' || BAR.has(node.type)) {
    return (
      <>
        <Title node={node} />
        {BAR.has(node.type) ? null : <LensChips id={node.id} />}
        {node.type === 'end' && node.outcome === 'failed' && node.stops_run ? (
          // AFD-460: said in words on the canvas: this end stops every host, not only its own.
          <span
            className="afd-end-stops"
            data-end-stops
            title="A host that ends here stops the run for every host"
          >
            stops all
          </span>
        ) : null}
        {node.type === 'end' && node.result?.trim() ? (
          // AFD-459: the word a run counts the hosts that end here by, under the end.
          <span
            className="afd-end-result"
            data-end-result
            title="Result label: a run counts the hosts that end here by this word"
          >
            {node.result.trim()}
          </span>
        ) : null}
      </>
    );
  }
  const status = node.status ?? 'draft';
  const todo = node.type === 'task' && !node.impl?.ref;
  // AFD-242: a disabled step says so in every mode; it has no code and no run to show.
  if (node.disabled && !near)
    return (
      <>
        <div className="afd-node-head">
          <StatusMark status={status} gap={gap} hurt={hurt} />
          <Title node={node} />
        </div>
        <LensChips id={node.id} />
        <div className="afd-node-sub" title={subLineTitle(node)}>
          {subLine(node)}
        </div>
      </>
    );
  const head = (
    <div className="afd-node-head">
      {/* AFS-232: TODO is no result: it shows on a step the run did not reach as well, so an
        ended or stopped run reads as a paused one does. */}
      {unreached && !todo ? null : runMode ? (
        <RunStatusMark node={node} status={status} gap={unreached ? NO_GAP : gap} />
      ) : (
        <StatusMark status={status} gap={gap} hurt={hurt} />
      )}
      <Title node={node} />
      {/* AFD-454: the step says what reverses it; the hover card shows what. */}
      {node.undo?.ref ? (
        <span
          className="afd-node-undo codicon codicon-discard"
          role="img"
          aria-label={`Has an undo: ${node.undo.kind}: ${node.undo.ref}`}
          title={`Undo: ${node.undo.kind}: ${node.undo.ref}`}
          data-node-undo
        />
      ) : null}
    </div>
  );
  if (near)
    return (
      <>
        {head}
        <LensChips id={node.id} />
        <SummaryRows node={node} max={lens ? 1 : 3} className="afd-node-summary" />
      </>
    );
  // AFD-448: a lens adds its chips under what the mode says of the step; it used to replace it,
  // so Code mode lost its drift state and Run mode its hosts while a lens was on. The node keeps
  // its height: one line of the mode, then the chips.
  if (lens) {
    const sub = subLine(node);
    return (
      <>
        {head}
        {runMode ? (
          <RunLine node={node} />
        ) : implementation ? (
          <CodeLines node={node} brief />
        ) : sub ? (
          <div
            className={`afd-node-sub${node.impl?.ref || node.condition ? ' mono' : ''}`}
            title={sub}
          >
            {sub}
          </div>
        ) : null}
        <LensChips id={node.id} />
      </>
    );
  }
  if (runMode)
    return (
      <>
        {head}
        <RunLine node={node} />
      </>
    );
  if (implementation)
    return (
      <>
        {head}
        <CodeLines node={node} />
      </>
    );
  const sub = subLine(node);
  return (
    <>
      {head}
      <div
        className={`afd-node-sub${node.impl?.ref || node.condition ? ' mono' : ''}`}
        title={subLineTitle(node)}
      >
        {sub}
      </div>
    </>
  );
});

export const FlowNodeView = memo(function FlowNodeView({ data, selected }: NodeProps<FlowRFNode>) {
  const { node, ports } = data.view;
  // A title being typed keeps its field, however far the canvas is zoomed out.
  const renaming = useUi((s) => s.renaming === node.id);
  const far = useStore(farSelector) && !renaming;
  const near = useStore(nearSelector);
  const role = data.role;
  const canExpand = useUi((s) => s.expandSubflows) && node.type === 'subflow' && role !== 'inner';
  const gap = useStatusGap(node);
  const dataLens = useUi((s) => s.lens === 'data');
  // Handles added or removed after mount must be measured again before wires can attach. Only on a
  // toggle: re-measuring every node on mount upsets the initial fit of the view.
  const updateInternals = useUpdateNodeInternals();
  const shownData = useRef(dataLens);
  useEffect(() => {
    if (shownData.current === dataLens) return;
    shownData.current = dataLens;
    updateInternals(node.id);
  }, [dataLens, node.id, updateInternals]);
  // AFD-243: the inner handles of a frame come and go with it.
  const shownRole = useRef(role);
  useEffect(() => {
    if (shownRole.current === role) return;
    shownRole.current = role;
    updateInternals(node.id);
  }, [role, node.id, updateInternals]);
  const lensChips = useUi((s) =>
    s.lens ? (s.lensView?.chips[node.id] ?? []).map((c) => c.text).join('|') : undefined,
  );
  // AFD-91: a lit step inside a subflow lights that subflow; with nothing of it on this level,
  // nothing dims (round 2: S11).
  const lit = useUi((s) => {
    if (!s.highlight) return '';
    const doc = s.snapshot?.doc;
    const shown = doc ? shownOn(modelOf(doc), s.highlight, s.level) : s.highlight;
    if (shown.length === 0) return '';
    return shown.includes(node.id) ? 'lens-hit' : 'lens-dim';
  });
  // AFD-381: the host the page picked: the steps it went through, the one it waits at.
  const hostMark = useUi((s) => hostMarkOf(s, node.id));
  // D-14: the node stays active while its port menu is open, so its ports do not vanish.
  const active = useUi((s) => s.portMenu?.ref.node === node.id);
  // The node a keyboard pick would choose (AFD-47).
  const pickAt = useUi((s) => s.pick !== null && s.pickAt === node.id);
  const runMode = useUi((s) => s.mode === 'run');
  const runState = useUi((s) => (s.mode === 'run' ? s.runNodes?.[node.id]?.state : undefined));
  // AFD-346: where a step-by-step run waits (a ring and the waiting hosts), and pause points.
  const pausedHosts = usePausedHere(node.id);
  const pausePoint = useUi((s) => s.stepRuns && s.pausePoints.includes(node.id));
  // AFD-371: a point with a condition or a count, or log only, has a dot of its own.
  const dot = useUi((s) => pointDot(s.pointSettings[node.id]));
  const dotWords = useUi((s) => pointWords(s.pointSettings[node.id]));
  const failurePaused = useUi(
    (s) =>
      s.mode === 'run' &&
      s.run?.state === 'running' &&
      s.run.step?.paused?.kind === 'failure' &&
      s.run.step.paused.node === node.id,
  );
  // AFS-205: in Run mode a step offers its pause point on hover, where the host runs step by step.
  const pauseHere = useUi(
    (s) => s.stepRuns && s.mode === 'run' && !!s.snapshot?.doc && pausableNode(node),
  );
  // AFD-85: changed outside the designer (a subflow: a step inside it was).
  const outside = useUi((s) =>
    s.outside?.nodes.includes(node.id)
      ? 'outside-mark'
      : s.outsideAround.includes(node.id)
        ? 'outside-inside'
        : '',
  );
  // AFD-104 (round 3: R9): what the outside change was, as the marked node's tooltip.
  const outsideLine = useUi((s) => {
    const change = outside === 'outside-mark' && s.outside?.changes?.find((c) => c.id === node.id);
    return change ? `Changed outside the designer: ${changeWords(change)}` : undefined;
  });
  const badge = useUi((s) => badgeOf(s.snapshot, node.id));
  // AFD-231: the first main output still open, in Design mode on a level that can be edited.
  const canAdd = useUi(
    (s) =>
      s.mode === 'design' &&
      !!s.snapshot?.doc &&
      takesEdits(s.snapshot) &&
      !sharedAround(s.snapshot.doc, s.level),
  );
  const mains = mainOutputs(node);
  const plusPort =
    canAdd && !far && !role
      ? ports.find((p) => p.state === 'open' && mains.includes(p.name))
      : undefined;
  const classes = [
    outside,
    runMode ? 'run-mode' : '',
    runState ? `run-${runState}` : '',
    pausedHosts !== undefined ? 'step-paused' : '',
    failurePaused ? 'step-failure-paused' : '',
    pausePoint ? 'has-pause-point' : '',
    'afd-node',
    `type-${node.type}`,
    // AFD-334: coloured as specified while it would not run.
    `status-${shownStatus(node.status ?? 'draft', gap)}`,
    purposeOf(node) ? 'handler' : '',
    node.type === 'end' && node.outcome === 'failed' ? 'outcome-failed' : '',
    selected ? 'selected' : '',
    active ? 'active' : '',
    pickAt ? 'afd-pick-at' : '',
    badge ? `has-problem problem-${badge.severity}` : '',
    hasGap(gap) ? 'params-missing' : '',
    node.disabled ? 'disabled' : '',
    role === 'frame' ? 'expanded' : '',
    role === 'inner' ? 'inner' : '',
    lit,
    hostMark ? `host-${hostMark}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    // The lens chips are also on the root, so tests read them at any zoom (far hides the body).
    <div
      className={classes}
      data-node-id={node.id}
      data-disabled={node.disabled ? 'true' : undefined}
      data-run-state={runState}
      data-step-paused={pausedHosts}
      data-pause-point={pausePoint ? 'true' : undefined}
      data-host-mark={hostMark}
      data-lens={lensChips}
      data-outside={outside || undefined}
      title={outsideLine}
    >
      {/* Hover margin around the node and its port labels (D-14 detail). */}
      <div className="afd-hover-zone" aria-hidden="true" />
      {ports.map((p) => (
        <PortHandle
          key={p.name}
          nodeId={node.id}
          type={node.type}
          port={p}
          readOnly={role === 'inner'}
          focusable={(selected || active) && role !== 'inner'}
          preview={hasPreview(node)}
        />
      ))}
      {canExpand && !far ? (
        <button
          type="button"
          className="afd-expand icon nodrag nopan"
          data-expand={role === 'frame' ? 'open' : 'closed'}
          title={
            role === 'frame'
              ? 'Collapse: show the subflow as one step'
              : 'Expand here: show the steps inside'
          }
          aria-label={role === 'frame' ? 'Collapse the subflow' : 'Expand the subflow here'}
          aria-expanded={role === 'frame'}
          tabIndex={-1}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            useUi.getState().toggleExpanded(node.id);
          }}
        >
          <span
            className={`codicon codicon-chevron-${role === 'frame' ? 'up' : 'down'}`}
            aria-hidden="true"
          />
        </button>
      ) : null}
      {badge && !far ? <ProblemMark node={node} badge={badge} /> : null}
      {pausedHosts !== undefined ? (
        <span
          className="afd-step-badge"
          role="img"
          aria-label={`Paused here: ${pausedHosts} host${pausedHosts === 1 ? '' : 's'} waiting`}
          title={`Paused here: ${pausedHosts} host${pausedHosts === 1 ? '' : 's'} waiting. ${stepKeysLine()}.`}
        >
          <span className="codicon codicon-debug-pause" aria-hidden="true" />
          {pausedHosts}
        </span>
      ) : null}
      {pausePoint || pauseHere ? (
        // AFS-205: the dot sets or takes away the pause point; shown faint on hover where none is.
        <button
          type="button"
          className={`afd-pause-point nodrag nopan${pausePoint ? (dot === 'on' ? '' : ` ${dot}`) : ' off'}`}
          aria-label={pausePoint ? 'Remove pause point' : 'Pause here'}
          aria-pressed={pausePoint}
          tabIndex={-1}
          data-pause-dot={pausePoint ? dot : 'off'}
          title={
            pausePoint
              ? dot === 'on'
                ? 'Pause point: a step-by-step run pauses here, also after Continue. Click to remove it.'
                : `${dotWords} Click to remove it; Edit Pause Point… in the step's menu changes it.`
              : 'Pause here: a step-by-step run pauses before this step, also after Continue'
          }
          onClick={(e) => {
            e.stopPropagation();
            togglePausePoint(node.id);
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        />
      ) : null}
      {role === 'frame' ? <InnerHandles ports={ports} /> : null}
      {plusPort ? (
        <PortPlus nodeId={node.id} port={plusPort} focusable={selected || active} />
      ) : null}
      {/* AFD-292: notify links attach on the left, clear of the failure wires on the right. */}
      {node.notify?.length ? (
        <Handle
          id="__notify_out"
          type="source"
          position={Position.Left}
          isConnectable={false}
          className="afd-notify-handle"
          style={{ top: '80%' }}
        />
      ) : null}
      {node.notified ? (
        <>
          <Handle
            id="__notify_in"
            type="target"
            position={Position.Left}
            isConnectable={false}
            className="afd-notify-handle"
            style={{ top: '20%' }}
          />
          <span
            className="afd-notify-badge codicon codicon-bell"
            role="img"
            aria-label="Runs when notified"
            title={`Runs when notified${node.notified.listen?.length ? `; listens to ${node.notified.listen.join(', ')}` : ''}`}
          />
        </>
      ) : null}
      {dataLens ? (
        <>
          {/* Data lens (decision 14): derived wires attach here, never to control ports. */}
          <Handle
            id="__data_in"
            type="target"
            position={Position.Left}
            isConnectable={false}
            className="afd-data-handle"
            style={{ top: '30%' }}
          />
          <Handle
            id="__data_out"
            type="source"
            position={Position.Right}
            isConnectable={false}
            className="afd-data-handle"
            style={{ top: '70%' }}
          />
        </>
      ) : null}
      {far ? <Title node={node} /> : <NodeBody node={node} near={near} gap={gap} />}
    </div>
  );
});
