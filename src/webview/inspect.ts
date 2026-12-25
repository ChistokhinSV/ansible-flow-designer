// What the integration tests read from the rendered designer (test mode only): nodes and their
// ports, the banner, the boundary frame, Run mode states and the lens chips (AFD-35: out of App).
import type { DomSummary } from '../core/protocol';
import { useUi } from './store';

export function domSummary(docVersion: number): DomSummary {
  const nodes = [...document.querySelectorAll<HTMLElement>('[data-node-id]')].map((el) => {
    const handles = [...el.querySelectorAll<HTMLElement>('[data-port]')];
    const names = (pred: (p: HTMLElement) => boolean) =>
      handles.filter(pred).map((p) => p.dataset.port ?? '');
    return {
      id: el.dataset.nodeId ?? '',
      legal: names(() => true),
      ports: names((p) => p.dataset.portState !== 'available'),
      rest: names((p) => p.dataset.rest === 'true'),
    };
  });
  const banner = document.querySelector<HTMLElement>('[data-banner-count]');
  const frame = document.querySelector<HTMLElement>('[data-frame]');
  const gaps = document.querySelector<HTMLElement>('[data-id-gaps]');
  return {
    docVersion,
    level: useUi.getState().level,
    nodes,
    edges: document.querySelectorAll('.react-flow__edge').length,
    wires: Object.fromEntries(
      [...document.querySelectorAll<SVGElement>('.react-flow__edge[data-id]')].map((el) => [
        el.dataset.id ?? '',
        el.querySelector('.react-flow__edge-path')?.getAttribute('d') ?? '',
      ]),
    ),
    annotations: document.querySelectorAll('[data-annotation-id]').length,
    banner: banner ? Number(banner.dataset.bannerCount) : null,
    idGaps: gaps ? Number(gaps.dataset.idGaps) : null,
    server: document.querySelector('[data-server-change]')?.textContent ?? null,
    past: document.querySelector('[data-past-banner]')?.textContent ?? null,
    merge: (() => {
      const note = document.querySelector<HTMLElement>('[data-merge-conflicts]');
      return note ? Number(note.dataset.mergeConflicts) : null;
    })(),
    frame: frame
      ? {
          ports: [...frame.querySelectorAll<HTMLElement>('[data-frame-port]')]
            .filter((p) => p.dataset.portState !== 'available')
            .map((p) => p.dataset.framePort ?? ''),
          // The wires, not their labels, which take the wire's classes (AFD-378).
          wires: document.querySelectorAll('.react-flow__edge.afd-boundary-edge').length,
        }
      : null,
    run:
      useUi.getState().mode === 'run'
        ? {
            nodes: Object.fromEntries(
              [...document.querySelectorAll<HTMLElement>('[data-node-id]')].map((el) => [
                el.dataset.nodeId ?? '',
                el.dataset.runState ?? '',
              ]),
            ),
            wires: Object.fromEntries(
              [...document.querySelectorAll<SVGElement>('.react-flow__edge[data-id]')].map((el) => [
                el.dataset.id ?? '',
                // AFD-378: labels are drawn over the wires, outside the wire's own element.
                document.querySelector(`[data-edge-label="${el.dataset.id}"]`)?.textContent ??
                  el.querySelector('.react-flow__edge-text')?.textContent ??
                  '',
              ]),
            ),
            // AFD-346: the node a step-by-step run waits before, with its waiting hosts.
            ...(() => {
              const el = document.querySelector<HTMLElement>('[data-step-paused]');
              return el?.dataset.nodeId
                ? { paused: { node: el.dataset.nodeId, hosts: Number(el.dataset.stepPaused) } }
                : {};
            })(),
          }
        : undefined,
    lens: lensSummary(),
  };
}

function lensSummary(): DomSummary['lens'] {
  const ui = useUi.getState();
  if (!ui.lens) return undefined;
  const nodes = [...document.querySelectorAll<HTMLElement>('[data-node-id]')];
  return {
    lens: ui.lens,
    chips: Object.fromEntries(
      nodes.map((el) => {
        const chips = el.dataset.lens ?? '';
        return [el.dataset.nodeId ?? '', chips ? chips.split('|') : []];
      }),
    ),
    findings: [...document.querySelectorAll<HTMLElement>('[data-finding]')].map(
      (el) => `${el.dataset.finding}${el.dataset.accepted ? ' (accepted)' : ''}`,
    ),
    dataWires: document.querySelectorAll('.react-flow__edge.afd-data-edge').length,
    highlighted: nodes
      .filter((el) => el.classList.contains('lens-hit'))
      .map((el) => el.dataset.nodeId ?? ''),
    card: [...document.querySelectorAll<HTMLElement>('[data-summary-card] dt')].map(
      (dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent ?? ''}`,
    ),
  };
}
