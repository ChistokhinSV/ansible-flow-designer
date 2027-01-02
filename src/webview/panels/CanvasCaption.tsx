// What the canvas shows right now, in words (AFD-83, wave 8 group I): in Code and Run, what the
// mode is for and that the graph only reads there; with a lens on, what the lens shows and, when no
// step on this level has anything for it, why (round 1: P10, P11). Design without a lens says
// nothing: the first screen keeps its controls.

import { useLayoutEffect, useRef } from 'react';
import { modelOf } from '../../core/flow/model';
import { lensCaption } from '../../core/lens/caption';
import { send } from '../bus';
import { CODE_READS, MODES, RUN_READS } from '../modes';
import { type UiState, useUi } from '../store';

/**
 * AFD-270: a viewer has one mode and no lens, so nothing to explain.
 * AFD-320: a past version (History) shows the Changes lens, which says what it compares.
 */
const explains = (s: UiState): boolean => !!s.snapshot?.doc && !(s.viewer && !s.past);

/** The lens explained over the canvas now, so its panel does not say the same beside it. */
export const useLensCaptioned = () => useUi((s) => explains(s) && !!s.lens);

export function CanvasCaption() {
  const mode = useUi((s) => s.mode);
  const lens = useUi((s) => s.lens);
  const view = useUi((s) => s.lensView);
  const doc = useUi((s) => s.snapshot?.doc);
  const level = useUi((s) => s.level);
  const targets = useUi((s) => s.lensFacts.inventory?.targets);
  const compare = useUi((s) => s.lensFacts.compare);
  const shown = useUi(explains);
  const silent = !doc || !shown || (mode === 'design' && !lens);
  // AFD-601: it lies over the canvas, which keeps its fits, Find and the minimap clear of it.
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (silent || !el) return;
    const measure = () => useUi.setState({ captionHeight: el.offsetHeight });
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => {
      seen.disconnect();
      useUi.setState({ captionHeight: 0 });
    };
  }, [silent]);
  if (!doc || silent) return null;
  const m = MODES.find((x) => x.id === mode);
  const nodes = (modelOf(doc).levels.get(level)?.nodes ?? []).map((n) => ({
    id: n.id,
    type: n.type,
  }));
  const c = lens ? lensCaption(lens, view, nodes, targets, compare) : undefined;
  return (
    <div className="afd-caption-place">
      <div
        ref={box}
        className="afd-canvas-caption"
        role="status"
        data-canvas-caption={lens ?? mode}
      >
        {mode !== 'design' && m ? (
          <p data-caption-mode={mode}>
            <strong>{m.label} mode</strong> ·<span className="afd-caption-hint"> {m.hint}.</span>{' '}
            {mode === 'code' ? CODE_READS : RUN_READS}
          </p>
        ) : null}
        {c ? (
          <p data-caption-lens={c.lens}>
            <strong>{c.label} lens</strong> · {c.what}.
            {c.also ? <span data-lens-also> {c.also}</span> : null}
            {c.empty ? (
              <>
                {' '}
                <span className="afd-caption-empty" data-lens-empty>
                  {c.empty}
                </span>
              </>
            ) : null}
            {c.setTargets ? (
              <>
                {' '}
                <button type="button" className="link" onClick={() => send({ type: 'setTargets' })}>
                  Set Targets…
                </button>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
    </div>
  );
}
