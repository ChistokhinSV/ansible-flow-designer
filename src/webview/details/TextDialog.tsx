// AFD-466: a multi-line field opened large. The text is edited in the coloured box of the YAML
// editor in template mode: `{{ }}` in colours, the variables the step can read completed, a name's
// origin on hover. Escape drops the typing, Ctrl+Enter (or Keep) keeps it; nothing is saved while
// the dialog is open, so one edit is one undo step.
import { type ReactNode, useId, useRef, useState } from 'react';
import type { RefChoice } from '../../core/catalog/draft';
import { useDialogFocus } from '../focus';
import { YamlField } from '../properties/YamlField';

export interface TextDialogProps {
  /** The field's label: the dialog's title. */
  title: string;
  value: string;
  /** What `{{ }}` may read here; none: the text is coloured, nothing is offered. */
  choices?: RefChoice[];
  placeholder?: string;
  /** What the field is for, under the title. */
  help?: ReactNode;
  /** Keeps the text, with the variables picked that the step does not have as inputs yet. */
  keep(text: string, picked: RefChoice[]): void;
  close(): void;
}

export function TextDialog({
  title,
  value,
  choices,
  placeholder,
  help,
  keep,
  close,
}: TextDialogProps) {
  const id = useId();
  const [text, setText] = useState(value);
  // AFD-505: what the field said as it opened: a change made meanwhile does not take the typing.
  const [opened] = useState(value);
  const picked = useRef<RefChoice[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const trap = useDialogFocus(box);
  const done = () => {
    keep(text, picked.current);
    close();
  };
  return (
    <div className="afd-modal-backdrop">
      <div
        ref={box}
        className="afd-modal afd-text-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        data-text-dialog
        onKeyDown={(e) => {
          trap(e);
          // The completion list takes its own Escape first (it stops the event).
          if (e.key === 'Escape' && !e.defaultPrevented) {
            e.preventDefault();
            e.stopPropagation();
            close();
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            e.stopPropagation();
            done();
          }
        }}
      >
        <h2 id={`${id}-title`}>{title}</h2>
        {help ? <p className="muted">{help}</p> : null}
        <YamlField
          id={`${id}-text`}
          text
          live
          label={title}
          value={opened}
          rows={14}
          placeholder={placeholder}
          {...(choices ? { choices } : {})}
          onChange={(v) => setText(typeof v === 'string' ? v : '')}
          onAddInput={(c) => {
            picked.current = [...picked.current, c];
          }}
        />
        <div className="afd-modal-actions">
          <span className="muted afd-text-dialog-keys">Ctrl+Enter keeps · Escape drops</span>
          <button type="button" className="secondary" onClick={close}>
            Cancel
          </button>
          <button type="button" className="primary" onClick={done}>
            Keep
          </button>
        </div>
      </div>
    </div>
  );
}

/** The button beside a multi-line field's label that opens it large. */
export function ExpandButton({ label, onClick }: { label: string; onClick(): void }) {
  return (
    <button
      type="button"
      className="icon afd-expand"
      aria-label={`Expand ${label}`}
      title={`Open ${label} in a larger editor`}
      data-expand={label}
      onClick={onClick}
    >
      <span className="codicon codicon-screen-full" aria-hidden="true" />
    </button>
  );
}
