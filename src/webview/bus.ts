// Message bus to the host: commands are requests answered by `ack`. The host is reached through a
// transport (transport.ts): VS Code's webview API, or what a web page gave mount().
import type { DriftAction } from '../core/drift/types';
import type { FlowCommand } from '../core/flow/commands';
import type { HostMessage, WebviewMessage } from '../core/protocol';
import type { ScenarioRequest } from '../core/scenario/edit';
import { pastAllows, VIEWER_REFUSAL, viewerAllows } from '../core/viewer';
import { type DesignerTransport, inVsCode, vscodeTransport } from './transport';

export interface Ack {
  ok: boolean;
  error?: string;
  created?: string;
  pasted?: string[];
}

let transport: DesignerTransport | undefined;
let unsubscribe: (() => void) | undefined;
const listeners = new Set<(m: HostMessage) => void>();
const pending = new Map<number, (a: Ack) => void>();
let nextReq = 1;
const inFlight = new Set<(n: number) => void>();
const told = () => {
  for (const l of inFlight) l(pending.size);
};

/** How many requests wait for their answer, each time it changes (AFD-46: "Saving…"). */
export function onInFlight(listener: (n: number) => void): () => void {
  inFlight.add(listener);
  return () => inFlight.delete(listener);
}

function receive(m: HostMessage): void {
  if (!m || typeof m !== 'object' || !('type' in m)) return;
  if (m.type === 'ack') {
    pending.get(m.reqId)?.({ ok: m.ok, error: m.error, created: m.created, pasted: m.pasted });
    pending.delete(m.reqId);
    told();
  }
  for (const l of listeners) l(m);
}

/**
 * The host the designer talks to from now on. In VS Code it is set when this module loads, as
 * before; a web page sets its own before the designer renders (mount.tsx).
 */
export function setTransport(next: DesignerTransport): void {
  unsubscribe?.();
  transport = next;
  unsubscribe = next.subscribe(receive);
}

if (inVsCode()) setTransport(vscodeTransport());

function host(): DesignerTransport {
  if (!transport) throw new Error('The designer has no host: call setTransport() first');
  return transport;
}

let viewer = false;
let past = false;
const allowed = (type: string) => (past ? pastAllows(type) : viewerAllows(type));

/**
 * AFD-270: from now on only a viewer's messages leave the designer (core/viewer.ts). The screen
 * hides what a viewer cannot do; this is what makes a missed button do nothing.
 */
export function restrictToViewer(): void {
  viewer = true;
}

/** AFD-320: a past version of the flow (History) reads only: no edits and no runs leave it. */
export function restrictToPast(): void {
  viewer = true;
  past = true;
}

export function send(message: WebviewMessage): void {
  if (viewer && !allowed(message.type)) return;
  host().post(message);
}

export function onHostMessage(listener: (m: HostMessage) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * AFD-152: how long a request may go unanswered. The host answers every request now, even when
 * its handler fails; this is the backstop, so "Saving…" never stays for good.
 */
export const REQUEST_TIMEOUT_MS = 120_000;

function request(make: (reqId: number) => WebviewMessage): Promise<Ack> {
  const reqId = nextReq++;
  // A viewer's request is answered here: the host never sees it.
  if (viewer && !allowed(make(reqId).type))
    return Promise.resolve({ ok: false, error: VIEWER_REFUSAL });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!pending.delete(reqId)) return;
      told();
      resolve({
        ok: false,
        error: `${transport?.hostName ?? 'The host'} did not answer in 2 minutes: the change may not have been made`,
      });
    }, REQUEST_TIMEOUT_MS);
    pending.set(reqId, (a) => {
      clearTimeout(timer);
      resolve(a);
    });
    told();
    send(make(reqId));
  });
}

/** A drift action the host carries out (M6: stubs, specs, re-sync), answered by `ack`. */
export const hostAction = (action: DriftAction): Promise<Ack> =>
  request((reqId) => ({ type: 'driftAction', reqId, action }));

/** AFD-116: a change to the flow's scenarios file, one edit, answered by `ack`. */
export const scenarioRequest = (req: ScenarioRequest) =>
  request((reqId) => ({ type: 'scenarioEdit', reqId, request: req }));

/** AFD-116: takes back the last scenario change made from the designer. */
export const scenarioUndo = () => request((reqId) => ({ type: 'scenarioUndo', reqId }));

/** A decision on an approval; the answer says whether the host took it. */
export const approve = (decision: Omit<Extract<WebviewMessage, { type: 'approve' }>, 'type'>) =>
  request((reqId) => ({ type: 'approve', reqId, ...decision }));

type StopMessage = Extract<WebviewMessage, { type: 'stopRun' | 'stepRun' }>;

/** How long VS Code has to say that it got a Stop. */
export const STOP_HEARD_MS = 5000;

/**
 * AFD-585: after the extension host crashed, Stop did nothing and nothing said so, while the run
 * went on. VS Code says at once that it got it; `unheard` is called when it does not. A web page's
 * host is not asked to: one of another version would not answer.
 */
export function sendStop(message: StopMessage, unheard: () => void): void {
  if (!inVsCode()) {
    send(message);
    return;
  }
  const reqId = nextReq++;
  const timer = setTimeout(() => {
    off();
    unheard();
  }, STOP_HEARD_MS);
  const off = onHostMessage((m) => {
    if (m.type !== 'ack' || m.reqId !== reqId) return;
    clearTimeout(timer);
    off();
  });
  send({ ...message, reqId });
}

let collecting: Promise<Ack>[] | undefined;

/**
 * AFD-505: the answers of the commands `work` sends at once. A field learns so whether what it
 * saved was taken, however many functions are between it and the command.
 */
export function acksOf(work: () => void): Promise<Ack>[] {
  const before = collecting;
  const acks: Promise<Ack>[] = [];
  collecting = acks;
  try {
    work();
  } finally {
    collecting = before;
  }
  return acks;
}

export const command = (cmd: FlowCommand): Promise<Ack> => {
  const ack = request((reqId) => ({ type: 'command', reqId, command: cmd }));
  collecting?.push(ack);
  return ack;
};

/** UI-only state kept by the host while the designer is hidden (viewport, panel widths). */
export function loadState<T>(): Partial<T> {
  return (host().getState() as Partial<T> | undefined) ?? {};
}

export function saveState<T>(state: T): void {
  host().setState(state);
}
