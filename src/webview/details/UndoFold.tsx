// AFD-454: what reverses a step (`undo`, a binding). Only raw YAML could set it, and only the
// Rollback pattern reads it, so nobody set one and Rollback left a step to build for every step.
// The binding picker is the Binding tab's own, given the step as if its undo were what it runs.
import { useEffect, useMemo, useState } from 'react';
import { type BindingDraft, draftImpl, draftOf } from '../../core/catalog/draft';
import type { FlowModel } from '../../core/flow/model';
import type { FlowNode } from '../../core/flow/types';
import { run } from '../actions';
import { Fold } from '../panels/Fold';
import { Implementation } from '../properties/Implementation';
import { TypedPart } from '../typed';
import { useDetailsReadOnly } from './readOnly';

export function UndoFold({ node, model }: { node: FlowNode; model: FlowModel }) {
  const readOnly = useDetailsReadOnly();
  const [draft, setDraft] = useState<BindingDraft | null>(null);
  const undo = node.undo?.ref ? node.undo : undefined;
  // The picker reads `impl`: the step with its undo in that place, and no keywords to keep.
  const asStep = useMemo<FlowNode>(() => ({ ...node, impl: undo }), [node, undo]);
  // Another step selected: a half-made choice does not follow to it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the node's id is the trigger.
  useEffect(() => setDraft(null), [node.id]);
  const edit = () =>
    setDraft({
      ...draftOf(asStep),
      // A step's result is registered; what undoes it registers one only if its file says so.
      register: undo?.register ?? '',
    });
  const save = async () => {
    const impl = draft && draftImpl(draft);
    if (!draft || !impl) return;
    const inputs = Object.keys(draft.inputs).length ? { inputs: draft.inputs } : {};
    const ack = await run({ kind: 'updateNode', id: node.id, patch: { undo: impl, ...inputs } });
    if (ack.ok) setDraft(null);
  };
  const params = Object.keys(undo?.params ?? {}).length;
  return (
    <section className="afd-section" data-section="undo">
      <Fold
        id="behavior-undo"
        open={!!undo || !!draft}
        summary={`Undo: what reverses this step${undo ? ` · ${undo.kind}: ${undo.ref}` : ''}`}
      >
        <p className="muted">
          Used when you add the Rollback pattern to a failure: its “Undo {node.title}” step is built
          from this. Nothing runs it by itself.
        </p>
        {draft ? (
          <div className="afd-undo-editor" data-undo-editor>
            <TypedPart name="">
              <Implementation node={asStep} model={model} draft={draft} setDraft={setDraft} />
            </TypedPart>
            <div className="afd-undo-actions">
              <button type="button" disabled={!draft.ref.trim()} onClick={() => void save()}>
                Save Undo
              </button>
              <button type="button" className="secondary" onClick={() => setDraft(null)}>
                Cancel
              </button>
            </div>
          </div>
        ) : undo ? (
          <>
            <p className="mono" data-undo={`${undo.kind}: ${undo.ref}`}>
              {undo.kind}: {undo.ref}
              {params ? (
                <span className="muted">
                  {' '}
                  · {params} parameter{params === 1 ? '' : 's'}
                </span>
              ) : null}
            </p>
            {readOnly ? null : (
              <div className="afd-undo-actions">
                <button type="button" className="secondary" onClick={edit}>
                  Change…
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() =>
                    void run({ kind: 'updateNode', id: node.id, patch: { undo: null } })
                  }
                >
                  Remove
                </button>
              </div>
            )}
          </>
        ) : readOnly ? (
          <p className="muted">None set.</p>
        ) : (
          <button type="button" className="secondary" onClick={edit}>
            Set Undo…
          </button>
        )}
      </Fold>
    </section>
  );
}
