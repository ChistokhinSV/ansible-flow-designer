// A Note, Section or Text on the canvas (AFD-65). No ports: it never runs. A Note on a node is a
// React Flow child of that node (its stored position is relative to it, as React Flow's is), and
// draws its own dashed tie, border to border. Double-click or Enter (the canvas) edits the Markdown
// as text: Ctrl+Enter or leaving the field saves (one edit), Escape cancels.
import { type Node, type NodeProps, NodeResizer, useInternalNode } from '@xyflow/react';
import { memo, useEffect, useRef, useState } from 'react';
import type { AnnotationView } from '../../core/flow/annotations';
import type { NodeView } from '../../core/flow/levelView';
import { plainText } from '../../core/view/markdown';
import { tieLine } from '../../core/view/tie';
import { run } from '../actions';
import { useUi } from '../store';
import { saveTyped, useSaveOnLeave } from '../typed';
import { MarkdownView } from './MarkdownView';

export type AnnotationRFNode = Node<{ view: AnnotationView; editable: boolean }, 'annotation'>;

const KIND_LABEL = { note: 'Note', section: 'Section', text: 'Text' } as const;

/** What a screen reader says: the kind and the first line. */
export function annotationName(view: AnnotationView): string {
  const first = plainText(view.annotation.text).split('\n')[0] ?? '';
  return `${KIND_LABEL[view.kind]}: ${first.slice(0, 80) || '(empty)'}`;
}

function Editor({
  id,
  text,
  section,
  done,
}: {
  id: string;
  text: string;
  section?: boolean;
  done(): void;
}) {
  // The side panel's field for the same text.
  const field = section ? 'Title (Markdown)' : 'Text (Markdown)';
  const [value, setValue] = useState(text);
  const [was] = useState(text);
  const box = useRef<HTMLTextAreaElement>(null);
  const finished = useRef(false);
  const opened = useRef(0);
  useEffect(() => {
    opened.current = performance.now();
    box.current?.focus();
    box.current?.select();
  }, []);
  const save = () => {
    if (finished.current) return;
    finished.current = true;
    saveTyped(
      { panel: `annotation:${id}`, owner: id, field },
      { typed: value, was, now: text },
      () => void run({ kind: 'updateAnnotation', id, patch: { text: value } }),
    );
    done();
  };
  useSaveOnLeave(id, save);
  return (
    <textarea
      ref={box}
      className="afd-annotation-editor nodrag nopan nowheel"
      aria-label="Annotation text (Markdown); Ctrl+Enter saves, Escape cancels"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={(e) => {
        // AFD-351: a Note just added from the palette lost its field to nothing (the page around
        // the canvas redrawing as the host answered), and typing went to the canvas. Focus going
        // nowhere right after the field opened is not leaving it: the field takes it back.
        if (!e.relatedTarget && document.hasFocus() && performance.now() - opened.current < 600) {
          requestAnimationFrame(() => box.current?.focus());
          return;
        }
        save();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finished.current = true;
          done();
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          save();
        }
        e.stopPropagation();
      }}
    />
  );
}

export const AnnotationNodeView = memo(function AnnotationNodeView({
  id,
  data,
  selected,
  parentId,
  positionAbsoluteX,
  positionAbsoluteY,
  width,
  height,
}: NodeProps<AnnotationRFNode>) {
  const { view, editable } = data;
  const a = view.annotation;
  const editing = useUi((s) => s.editingAnnotation === id);
  const setEditing = useUi((s) => s.editAnnotation);
  const parent = useInternalNode(parentId ?? '');
  const w = width ?? view.width;
  const h = height ?? view.height;
  // The tie, in this node's own coordinates.
  let tie: ReturnType<typeof tieLine>;
  if (parentId && parent?.measured.width && parent.measured.height) {
    const rel = {
      x: positionAbsoluteX - parent.internals.positionAbsolute.x,
      y: positionAbsoluteY - parent.internals.positionAbsolute.y,
    };
    const line = tieLine(
      { ...rel, width: w, height: h },
      { x: 0, y: 0, width: parent.measured.width, height: parent.measured.height },
      // AFD-350: clear of the ports shown at rest (wired, open fail) and their wires' stubs;
      // AFD-351: and, where it can, of those shown on hover and their labels.
      (parent.data as { view?: NodeView }).view?.ports.map((p) => ({
        side: p.side,
        offset: p.offset,
        ...(p.rest ? {} : { optional: true }),
      })) ?? [],
    );
    tie = line && {
      from: { x: line.from.x - rel.x, y: line.from.y - rel.y },
      to: { x: line.to.x - rel.x, y: line.to.y - rel.y },
    };
  }
  const classes = [
    'afd-annotation',
    `afd-kind-${view.kind}`,
    `color-${a.color ?? (view.kind === 'note' ? 'yellow' : 'gray')}`,
    view.kind === 'text' ? `size-${a.size ?? 'm'}` : '',
    selected ? 'selected' : '',
  ]
    .filter(Boolean)
    .join(' ');
  // Not when another one is edited by now.
  const stop = () => {
    if (useUi.getState().editingAnnotation === id) setEditing(null);
  };
  const body = editing ? (
    <Editor id={id} text={a.text} done={stop} />
  ) : (
    <div className="afd-annotation-text">
      <MarkdownView text={a.text} />
    </div>
  );
  return (
    <div
      className={classes}
      data-annotation-id={a.id}
      data-annotation-kind={view.kind}
      style={{ width: w, height: h }}
    >
      {selected && editable && !editing ? (
        <NodeResizer
          minWidth={40}
          minHeight={24}
          color="var(--afd-accent)"
          onResizeEnd={(_e, p) =>
            void run({
              kind: 'updateAnnotation',
              id,
              patch: {
                x: Math.round(p.x),
                y: Math.round(p.y),
                width: Math.round(p.width),
                height: Math.round(p.height),
              },
            })
          }
        />
      ) : null}
      {tie ? (
        <svg className="afd-tie" aria-hidden="true" overflow="visible" width="1" height="1">
          <line x1={tie.from.x} y1={tie.from.y} x2={tie.to.x} y2={tie.to.y} />
        </svg>
      ) : null}
      {view.kind === 'section' ? (
        <>
          {/* AFD-68: the whole bar is the handle, and looks it. */}
          <div
            className="afd-annotation-title"
            title={editing ? undefined : 'Drag to move the section and what is inside it'}
          >
            <span className="afd-annotation-grip codicon codicon-gripper" aria-hidden="true" />
            <div className="afd-annotation-title-text">
              {editing ? (
                <Editor id={id} text={a.text} section done={stop} />
              ) : (
                <MarkdownView text={a.text} />
              )}
            </div>
          </div>
          <div className="afd-annotation-body" />
        </>
      ) : (
        body
      )}
    </div>
  );
});
