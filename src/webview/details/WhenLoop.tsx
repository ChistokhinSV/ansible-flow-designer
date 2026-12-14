// AFD-452: the task keywords most steps use, as fields: when, loop, changed_when, failed_when and
// ignore_errors. They stay where they are in the flow (impl.keywords), so nothing about the file
// or the generated task changes; a value a field cannot hold (a list of conditions, a loop
// written as a list) is said to be under Other keywords, where the YAML box edits it.
import { useId } from 'react';
import type { RefChoice } from '../../core/catalog/draft';
import type { ContractField, FlowNode } from '../../core/flow/types';
import { Fold } from '../panels/Fold';
import { CommitField } from '../panels/fields';
import { ExprField } from './ExprField';

/** The keywords this fold edits. */
export const FIELD_KEYWORDS = [
  'when',
  'loop',
  'changed_when',
  'failed_when',
  'ignore_errors',
] as const;
type FieldKeyword = (typeof FIELD_KEYWORDS)[number];

const simple = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** AFD-453: keywords with a field in another fold, by the value the field holds. */
const SWITCHES: ReadonlySet<string> = new Set(['run_once', 'no_log', 'check_mode', 'diff']);
const TEXTS: ReadonlySet<string> = new Set(['delegate_to', 'become_method']);
const MAPS: ReadonlySet<string> = new Set(['vars', 'environment']);

/** A map of names to plain values: what the name and value rows hold. */
const plainMap = (v: unknown): boolean =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(simple);

/**
 * Whether a field shows the keyword's value (the YAML box shows the rest). `kind`: the binding;
 * a role step's `vars` has no field (role variables are its parameters).
 */
export function inField(key: string, value: unknown, kind?: string): boolean {
  if (SWITCHES.has(key)) return typeof value === 'boolean';
  if (TEXTS.has(key)) return typeof value === 'string';
  if (MAPS.has(key)) return plainMap(value) && !(key === 'vars' && kind === 'role');
  if (!(FIELD_KEYWORDS as readonly string[]).includes(key)) return false;
  return key === 'ignore_errors' ? typeof value === 'boolean' : simple(value);
}

/** The keywords the YAML box edits: all but the ones a field shows. */
export function otherKeywords(keywords: Record<string, unknown> | undefined, kind?: string) {
  return Object.fromEntries(
    Object.entries(keywords ?? {}).filter(([k, v]) => !inField(k, v, kind)),
  );
}

/** A bare expression as stored: true and false as YAML reads them, empty as unset. */
function exprValue(text: string): string | boolean | undefined {
  const t = text.trim();
  if (!t) return undefined;
  return t === 'true' ? true : t === 'false' ? false : t;
}

const NO_BRACES = (text: string) =>
  text.includes('{{')
    ? 'No braces here: Ansible reads it as an expression (version is version("17.9", "<"))'
    : undefined;

const EXPRESSIONS: readonly {
  key: Exclude<FieldKeyword, 'loop' | 'ignore_errors'>;
  label: string;
  placeholder: string;
}[] = [
  {
    key: 'when',
    label: 'Run when · only on hosts where this holds',
    placeholder: 'ansible_network_os == "ios"',
  },
  {
    key: 'changed_when',
    label: 'Changed when · when the step counts as changed (false: never)',
    placeholder: 'false',
  },
  {
    key: 'failed_when',
    label: 'Failed when · when the step counts as failed',
    placeholder: "'ERROR' in result.stdout",
  },
];

export function WhenLoop({
  node,
  blocked,
  choices,
  onChange,
}: {
  node: FlowNode;
  /** Why the step takes no task keywords (unbound, or a playbook). */
  blocked?: string;
  /** What an expression can read: the step's variables and its own result. */
  choices: RefChoice[];
  /** The binding's keywords as they are now, and the inputs picked that the step lacks. */
  onChange(keywords: Record<string, unknown>, inputs: Record<string, ContractField>): void;
}) {
  const failId = useId();
  const keywords = node.impl?.keywords ?? {};
  const set = (key: string, value: unknown, inputs: Record<string, ContractField> = {}) => {
    const next = { ...keywords };
    if (value === undefined) delete next[key];
    else next[key] = value;
    onChange(next, inputs);
  };
  const held = FIELD_KEYWORDS.filter((k) => keywords[k] !== undefined);
  const withLoop = Object.keys(keywords).find((k) => k.startsWith('with_'));
  /** A value the YAML box holds: said here, so the field does not read as unset. */
  const elsewhere = (key: FieldKeyword) =>
    keywords[key] !== undefined && !inField(key, keywords[key]) ? (
      <p className="muted" data-keyword-elsewhere={key}>
        <code>{key}</code> is set as YAML: edit it under Other keywords.
      </p>
    ) : null;
  return (
    <section className="afd-section" data-when-loop>
      <Fold
        id="execution-when-loop"
        open={held.length > 0 || !!withLoop}
        summary={`When and loop${held.length ? ` · ${held.length} set` : ''}`}
      >
        {blocked ? (
          <p className="muted" data-when-loop-blocked>
            {blocked}
          </p>
        ) : (
          <>
            {EXPRESSIONS.slice(0, 1).map((f) => (
              <div key={f.key}>
                {elsewhere(f.key) ?? (
                  <ExprField
                    label={f.label}
                    value={inField(f.key, keywords[f.key]) ? String(keywords[f.key]) : ''}
                    choices={choices}
                    placeholder={f.placeholder}
                    validate={NO_BRACES}
                    onCommit={(v, inputs) => set(f.key, exprValue(v), inputs)}
                  />
                )}
              </div>
            ))}
            {withLoop ? (
              <p className="muted" data-keyword-elsewhere="loop">
                This step repeats with <code>{withLoop}</code>, set as YAML under Other keywords.
                {withLoop === 'with_list' && keywords.loop === undefined ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="link"
                      data-to-loop
                      onClick={() => {
                        // The same list under the keyword Ansible recommends, in its place.
                        onChange(
                          Object.fromEntries(
                            Object.entries(keywords).map(([k, v]) => [
                              k === withLoop ? 'loop' : k,
                              v,
                            ]),
                          ),
                          {},
                        );
                      }}
                    >
                      Change to loop
                    </button>
                  </>
                ) : null}
              </p>
            ) : (
              (elsewhere('loop') ?? (
                <CommitField
                  label="Repeat for each · a list: parameters read the item as {{ item }}"
                  value={inField('loop', keywords.loop) ? String(keywords.loop) : ''}
                  mono
                  placeholder="{{ interfaces }}"
                  onCommit={(v) => set('loop', v.trim() || undefined)}
                />
              ))
            )}
            {EXPRESSIONS.slice(1).map((f) => (
              <div key={f.key}>
                {elsewhere(f.key) ?? (
                  <ExprField
                    label={f.label}
                    value={inField(f.key, keywords[f.key]) ? String(keywords[f.key]) : ''}
                    choices={choices}
                    placeholder={f.placeholder}
                    validate={NO_BRACES}
                    onCommit={(v, inputs) => set(f.key, exprValue(v), inputs)}
                  />
                )}
              </div>
            ))}
            {elsewhere('ignore_errors') ?? (
              <div className="afd-field">
                <label htmlFor={failId}>On failure</label>
                <select
                  id={failId}
                  className="afd-input"
                  value={keywords.ignore_errors === true ? 'on' : 'stop'}
                  onChange={(e) => set('ignore_errors', e.target.value === 'on' ? true : undefined)}
                >
                  <option value="stop">The host stops here (it takes the failed port)</option>
                  <option value="on">The host carries on through ok_hosts (ignore_errors)</option>
                </select>
              </div>
            )}
          </>
        )}
      </Fold>
    </section>
  );
}
