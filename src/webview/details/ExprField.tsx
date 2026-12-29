// Fields that hold a bare expression (AFD-227): a decision's Condition and Until. Ansible reads
// them without braces, so they are chip fields in expression mode: coloured as one expression,
// completed as one (the node's variables, filters, tests, a result's fields), and `@` puts in a
// bare name. They save as CommitField saves: on Enter and when the focus leaves, Escape takes the
// typing back, and a value `validate` refuses is not saved but stays in the field, with why.
import { useId, useRef } from 'react';
import type { RefChoice } from '../../core/catalog/draft';
import { exprRefs } from '../../core/flow/jinja';
import type { ContractField } from '../../core/flow/types';
import { ChipField } from '../properties/ChipField';
import { saveChecked, TypedNote, useTyped } from '../typed';

/**
 * A field's typing, saved as a whole (AFD-112, AFD-227): the draft, what Enter, Escape and leaving
 * do, and the inputs picked with `@` that the step does not have yet, saved with the value when
 * it still reads them.
 */
export function useCommitDraft(
  field: string,
  shown: string,
  opts: {
    /** Why a text cannot be saved: it stays in the field, with this. */
    invalid?(text: string): string | undefined;
    onCommit(text: string, inputs: Record<string, ContractField>): void;
  },
) {
  // AFD-505: the typing stays the person's until it is saved, or they drop it.
  const typed = useTyped(field, shown);
  const latest = useRef(typed);
  latest.current = typed;
  const commit = (how?: { retry?: boolean; mine?: boolean }) => {
    const { inputs: picked } = latest.current;
    const work = (text: string) => {
      // Only the inputs the value still reads.
      const reads = new Set(exprRefs(text));
      opts.onCommit(text, Object.fromEntries(Object.entries(picked).filter(([n]) => reads.has(n))));
    };
    saveChecked(latest.current, opts.invalid, work, how);
  };
  const addInput = (c: RefChoice) => {
    if (c.field) typed.addInput(c.name, c.field);
  };
  return {
    draft: typed.text,
    refused: typed.refused,
    change: (v: string) => typed.change(v),
    revert: typed.revert,
    commit: () => commit(),
    enter: () => commit({ retry: true }),
    addInput,
    note: <TypedNote typed={typed} save={() => commit({ mine: true })} />,
  };
}

export function ExprField({
  label,
  value,
  choices,
  placeholder,
  problem,
  validate,
  onCommit,
}: {
  label: string;
  value: string;
  /** What the expression can read: the node's variables (and a step's own result). */
  choices: RefChoice[];
  placeholder?: string;
  /** A problem the flow check found with the stored value. */
  problem?: string;
  validate?(text: string): string | undefined;
  onCommit(text: string, inputs: Record<string, ContractField>): void;
}) {
  const id = useId();
  const d = useCommitDraft(label, value, { invalid: validate, onCommit });
  const error = d.refused ? undefined : d.draft !== value ? validate?.(d.draft) : problem;
  return (
    <div className="afd-field" data-expr-field>
      <label htmlFor={id}>{label}</label>
      <ChipField
        id={id}
        label={label}
        mode="expr"
        value={d.draft}
        onChange={d.change}
        choices={choices}
        onAddInput={d.addInput}
        onEnter={d.enter}
        onEscape={d.revert}
        onLeave={d.commit}
        placeholder={placeholder}
      />
      {d.note}
      {error ? <div className="afd-field-error">{error}</div> : null}
    </div>
  );
}
