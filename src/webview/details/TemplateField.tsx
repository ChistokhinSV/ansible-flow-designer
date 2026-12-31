// AFD-466: a text the run renders once for the hosts that reach the step (a summary, an
// approval's message): Markdown with `{{ }}`. Edited in the YAML box's template mode, so `{{ }}`
// is coloured, the step's variables are completed and a name shows where its value comes from;
// Expand opens the same editor large. Saved when the focus leaves (or Keep in the dialog); a
// variable picked that is not an input yet becomes one in the same edit, when the text reads it.
import { useMemo, useState } from 'react';
import { type RefChoice, refChoices } from '../../core/catalog/draft';
import { namesIn } from '../../core/flow/jinja';
import { modelOf } from '../../core/flow/model';
import type { ContractField, FlowNode } from '../../core/flow/types';
import { YamlField } from '../properties/YamlField';
import { useUi } from '../store';
import { useTyped } from '../typed';
import { ExpandButton, TextDialog } from './TextDialog';

/** What every rendered summary and message reads besides the step's inputs. */
const RUN_VARS: RefChoice[] = [
  { name: 'afd_hosts', label: 'afd_hosts', detail: 'the hosts that reached this step' },
  { name: 'afd_each', label: 'afd_each', detail: "each host's inputs, by host" },
];

/** Of the inputs picked, those the text still names: alone, or of each host (`has.os_version`). */
export function pickedInputs(
  text: string,
  chosen: readonly { name: string; field?: ContractField }[],
): Record<string, ContractField> {
  const names = namesIn(text);
  const out: Record<string, ContractField> = {};
  for (const c of chosen) if (c.field && names.has(c.name)) out[c.name] = c.field;
  return out;
}

export function TemplateField({
  node,
  label,
  help,
  value,
  placeholder,
  onCommit,
}: {
  node: FlowNode;
  label: string;
  help: string;
  value: string;
  placeholder?: string;
  onCommit(text: string, inputs: Record<string, ContractField>): void;
}) {
  const flowDoc = useUi((s) => s.snapshot?.doc);
  const choices = useMemo(
    () => [
      ...(flowDoc ? refChoices(modelOf(flowDoc), node).filter((c) => !c.expose) : []),
      ...RUN_VARS,
    ],
    [flowDoc, node],
  );
  const [large, setLarge] = useState<{ was: string } | null>(null);
  const typed = useTyped(label, value);
  const save = (text: string, also: RefChoice[] = []) => {
    const chosen = [
      ...Object.entries(typed.inputs).map(([name, field]) => ({ name, field })),
      ...also,
    ];
    const inputs = pickedInputs(text, chosen);
    if (text === value && Object.keys(inputs).length === 0) return;
    onCommit(text, inputs);
  };
  const id = `afd-template-${node.id}-${label.toLowerCase()}`;
  return (
    <div className="afd-field" data-template-field={label}>
      <div className="afd-field-head">
        <label htmlFor={id}>{label}</label>
        <ExpandButton label={label} onClick={() => setLarge({ was: typed.was })} />
      </div>
      <YamlField
        typedAs={label}
        id={id}
        text
        label={label}
        value={value}
        rows={3}
        {...(placeholder ? { placeholder } : {})}
        choices={choices}
        onAddInput={(c) => {
          if (c.field) typed.addInput(c.name, c.field);
        }}
        onChange={(v) => save(typeof v === 'string' ? v : '')}
      />
      <span className="afd-help">{help}</span>
      {large ? (
        <TextDialog
          title={label}
          value={typed.text}
          choices={choices}
          help={help}
          {...(placeholder ? { placeholder } : {})}
          keep={(text, also) => {
            typed.change(text, large.was);
            typed.save(() => save(text, also), { retry: true });
          }}
          close={() => setLarge(null)}
        />
      ) : null}
    </div>
  );
}
