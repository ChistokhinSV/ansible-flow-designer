// Inputs that commit on Enter or blur and revert on Escape, so each edit is one command (one undo
// step) instead of one per keystroke.
import { type KeyboardEvent, useId, useRef, useState } from 'react';
import { ExpandButton, TextDialog } from '../details/TextDialog';
import { useFocusRequest } from '../focus';
import type { FocusRequest } from '../store';
import { TypedNote, useTyped } from '../typed';

interface CommitProps {
  label: string;
  /** AFD-297: what the field is for, in a muted line under it (the label stays short). */
  help?: string;
  value: string;
  onCommit(value: string): void;
  multiline?: boolean;
  mono?: boolean;
  placeholder?: string;
  /** Returns an error message for invalid input; the value is not committed then. */
  validate?(value: string): string | undefined;
  /** Takes the focus (text selected) when this field is requested: F2 Rename, Edit reason. */
  focusKey?: FocusRequest['field'];
  /** A problem the flow check found with the stored value (AFD-44), shown under the field. */
  problem?: string;
  /** Values the browser offers as the person types (a datalist; AFD-103: Until's fields). */
  suggestions?: readonly string[];
  /** AFS-224: the field's tooltip. */
  title?: string;
  /** AFS-224: a second muted line under the help (what an empty value means here). */
  note?: string;
}

export function CommitField({
  label,
  help,
  value,
  onCommit,
  multiline,
  mono,
  placeholder,
  validate,
  focusKey,
  problem,
  suggestions,
  title,
  note,
}: CommitProps) {
  const id = useId();
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useFocusRequest(focusKey, ref);
  // AFD-505: the typing stays the person's until it is saved, or they drop it.
  const typed = useTyped(label, value);
  const draft = typed.text;
  // AFD-466: a multi-line field opens large; what is kept there is saved as one edit.
  const [large, setLarge] = useState<{ was: string } | null>(null);
  // Escape blurs the field; the blur must not commit what Escape just reverted (AFD-30).
  const reverting = useRef(false);
  const error = draft !== value ? validate?.(draft) : problem;
  const commit = (opts?: { retry?: boolean; mine?: boolean }) => {
    if (reverting.current) {
      reverting.current = false;
      return;
    }
    // An invalid text is taken back; not one typed over a value that is no longer there.
    if (draft !== value && validate?.(draft)) {
      if (!typed.overtaken) typed.revert();
      return;
    }
    typed.save(onCommit, opts);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      // The field handles it: the page around it (Properties) stays open.
      e.preventDefault();
      reverting.current = true;
      typed.revert();
      (e.target as HTMLElement).blur();
      reverting.current = false;
    } else if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      commit({ retry: true });
    }
  };
  const common = {
    id,
    ref,
    value: draft,
    placeholder,
    className: `afd-input${mono ? ' mono' : ''}${error ? ' invalid' : ''}`,
    onBlur: () => commit(),
    onKeyDown,
    // AFD-334 (AFS-156): named by its label for every reader, also one that takes a placeholder
    // or the value before a label's for= (Key and Owner were read as their values).
    'aria-label': label,
    ...(title ? { title } : {}),
    'aria-invalid': !!error,
    'aria-describedby': error ? `${id}-error` : undefined,
  };
  return (
    <div className="afd-field">
      {multiline ? (
        <div className="afd-field-head">
          <label htmlFor={id}>{label}</label>
          <ExpandButton label={label} onClick={() => setLarge({ was: typed.was })} />
        </div>
      ) : (
        <label htmlFor={id}>{label}</label>
      )}
      {large ? (
        <TextDialog
          title={label}
          value={draft}
          {...(placeholder ? { placeholder } : {})}
          {...(help ? { help } : {})}
          keep={(text) => {
            typed.change(text, large.was);
            if (!validate?.(text)) typed.save(onCommit, { retry: true });
          }}
          // The dialog gives the focus back to Expand.
          close={() => setLarge(null)}
        />
      ) : null}
      {multiline ? (
        <textarea {...common} rows={3} onChange={(e) => typed.change(e.target.value)} />
      ) : (
        <input
          {...common}
          list={suggestions?.length ? `${id}-list` : undefined}
          onChange={(e) => typed.change(e.target.value)}
        />
      )}
      {suggestions?.length ? (
        <datalist id={`${id}-list`}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      ) : null}
      <TypedNote typed={typed} save={() => commit({ mine: true })} />
      {error ? (
        <div className="afd-field-error" id={`${id}-error`}>
          {error}
        </div>
      ) : help ? (
        <span className="afd-help">{help}</span>
      ) : null}
      {note ? (
        <span className="afd-help" data-field-note>
          {note}
        </span>
      ) : null}
    </div>
  );
}

export function ReadOnly({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="afd-field">
      <span className="afd-label">{label}</span>
      <span className={`afd-readonly${mono ? ' mono' : ''}`}>{value}</span>
    </div>
  );
}
