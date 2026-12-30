// AFD-453: more task keywords as fields, in the fold that asks their question: where the task
// runs (delegate_to, run_once), as whom and how openly (become_method, no_log), what a check does
// (check_mode, diff), and what it is given (vars, environment). Like When and loop (AFD-452) they
// stay in impl.keywords; `inField` (WhenLoop.tsx) says which values a field holds.
import { useId } from 'react';
import type { FlowNode } from '../../core/flow/types';
import { acksOf } from '../bus';
import { Fold } from '../panels/Fold';
import { CommitField } from '../panels/fields';
import { TypedPart, useTyped } from '../typed';
import { inField } from './WhenLoop';

export type KeywordGroup = 'Targeting' | 'Privilege';
type Keywords = Record<string, unknown>;
type Save = (keywords: Keywords) => void;

const GROUP_KEYS: Record<KeywordGroup, readonly string[]> = {
  Targeting: ['delegate_to', 'run_once'],
  Privilege: ['become_method', 'no_log'],
};
/** What the fold's summary names, beside its settings. */
export const GROUP_NAMES: Record<KeywordGroup, readonly string[]> = {
  Targeting: ['delegate to', 'run once'],
  Privilege: ['become method', 'hide output'],
};

/** How many of a group's keyword fields are set (the fold opens and counts them). */
export function keywordsSetIn(group: string, node: FlowNode): number {
  const keywords = node.impl?.keywords ?? {};
  return (GROUP_KEYS[group as KeywordGroup] ?? []).filter((k) => keywords[k] !== undefined).length;
}

const withKey = (keywords: Keywords, key: string, value: unknown): Keywords => {
  const next = { ...keywords };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
};

/** A keyword whose value is YAML a field cannot hold: said, so the field does not read as unset. */
function Elsewhere({ name }: { name: string }) {
  return (
    <p className="muted" data-keyword-elsewhere={name}>
      <code>{name}</code> is set as YAML: edit it under Other keywords.
    </p>
  );
}

function Check({
  node,
  name,
  label,
  help,
  save,
}: {
  node: FlowNode;
  name: string;
  label: string;
  help: string;
  save: Save;
}) {
  const keywords = node.impl?.keywords ?? {};
  if (keywords[name] !== undefined && !inField(name, keywords[name], node.impl?.kind))
    return <Elsewhere name={name} />;
  return (
    <label className="afd-check" data-keyword-field={name}>
      <input
        type="checkbox"
        checked={keywords[name] === true}
        onChange={(e) => save(withKey(keywords, name, e.target.checked ? true : undefined))}
      />
      {label} <span className="muted">{help}</span>
    </label>
  );
}

function Text({
  node,
  name,
  label,
  placeholder,
  save,
}: {
  node: FlowNode;
  name: string;
  label: string;
  placeholder: string;
  save: Save;
}) {
  const keywords = node.impl?.keywords ?? {};
  if (keywords[name] !== undefined && !inField(name, keywords[name], node.impl?.kind))
    return <Elsewhere name={name} />;
  return (
    <div data-keyword-field={name}>
      <CommitField
        label={label}
        value={keywords[name] === undefined ? '' : String(keywords[name])}
        mono
        placeholder={placeholder}
        onCommit={(v) => save(withKey(keywords, name, v.trim() || undefined))}
      />
    </div>
  );
}

/** The keyword fields of a settings fold, after its settings. */
export function KeywordExtras({
  group,
  node,
  save,
  moveBecomeUser,
}: {
  group: KeywordGroup;
  node: FlowNode;
  save: Save;
  /** Format 2: `become_user` has a setting; one written as a keyword can move there. */
  moveBecomeUser?(user: string, rest: Keywords): void;
}) {
  const keywords = node.impl?.keywords ?? {};
  if (group === 'Targeting')
    return (
      <>
        <Text
          node={node}
          name="delegate_to"
          label="Delegate to · run the task on another host (localhost), once for each host that arrives"
          placeholder="localhost"
          save={save}
        />
        <Check
          node={node}
          name="run_once"
          label="Run once"
          help="on one host only, for all of them"
          save={save}
        />
      </>
    );
  const user = keywords.become_user;
  return (
    <>
      <Text
        node={node}
        name="become_method"
        label="Become method · how the task escalates (sudo, su, enable)"
        placeholder="sudo"
        save={save}
      />
      {typeof user === 'string' && moveBecomeUser ? (
        <p className="muted" data-become-user-keyword>
          <code>become_user: {user}</code> is set under Other keywords.{' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              const { become_user: _moved, ...rest } = keywords;
              moveBecomeUser(user, rest);
            }}
          >
            Move to Become user
          </button>
        </p>
      ) : null}
      <Check
        node={node}
        name="no_log"
        label="Hide output"
        help="keep what the step reads and returns out of logs and run output (no_log)"
        save={save}
      />
    </>
  );
}

const TRISTATE = (v: unknown) => (v === true ? 'yes' : v === false ? 'no' : '');

function Choice({
  node,
  name,
  label,
  options,
  save,
}: {
  node: FlowNode;
  name: string;
  label: string;
  /** What unset, true and false mean here. */
  options: [unset: string, yes: string, no: string];
  save: Save;
}) {
  const id = useId();
  const keywords = node.impl?.keywords ?? {};
  if (keywords[name] !== undefined && !inField(name, keywords[name], node.impl?.kind))
    return <Elsewhere name={name} />;
  return (
    <div className="afd-field" data-keyword-field={name}>
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        className="afd-input"
        value={TRISTATE(keywords[name])}
        onChange={(e) =>
          save(
            withKey(
              keywords,
              name,
              e.target.value === 'yes' ? true : e.target.value === 'no' ? false : undefined,
            ),
          )
        }
      >
        <option value="">{options[0]}</option>
        <option value="yes">{options[1]}</option>
        <option value="no">{options[2]}</option>
      </select>
    </div>
  );
}

/** Name and value rows of a keyword that holds a map (vars, environment). */
function Pairs({
  node,
  name,
  title,
  help,
  example,
  save,
}: {
  node: FlowNode;
  name: string;
  title: string;
  help: string;
  example: [name: string, value: string];
  save: Save;
}) {
  const nameId = useId();
  const valueId = useId();
  // Kept until it is added: a variable typed here and not added was gone with the panel.
  const nameBox = useTyped(`${title}: new name`, '');
  const valueBox = useTyped(`${title}: new value`, '');
  const newName = nameBox.text;
  const newValue = valueBox.text;
  const keywords = node.impl?.keywords ?? {};
  const held = keywords[name];
  if (held !== undefined && !inField(name, held, node.impl?.kind)) return <Elsewhere name={name} />;
  const rows = Object.entries((held as Record<string, unknown> | undefined) ?? {});
  const put = (map: Record<string, unknown>) =>
    save(withKey(keywords, name, Object.keys(map).length ? map : undefined));
  const taken = rows.some(([k]) => k === newName.trim());
  const add = () => {
    const key = newName.trim();
    if (!key || taken) return;
    const acks = acksOf(() => put({ ...Object.fromEntries(rows), [key]: newValue }));
    nameBox.revert();
    valueBox.revert();
    // AFD-505: refused: what was typed comes back, to be added again.
    void Promise.all(acks).then((all) => {
      if (all.every((a) => a.ok)) return;
      nameBox.restore(newName);
      valueBox.restore(newValue);
    });
  };
  return (
    <TypedPart name={name}>
      <fieldset className="afd-keyword-pairs" data-keyword-field={name}>
        <legend>
          {title} <span className="muted">{help}</span>
        </legend>
        {rows.map(([key, value]) => (
          <div className="afd-keyword-pair" key={key}>
            <CommitField
              label={key}
              value={String(value)}
              mono
              onCommit={(v) =>
                put(Object.fromEntries(rows.map(([k, old]) => [k, k === key ? v : old])))
              }
            />
            <button
              type="button"
              className="icon afd-edit-only"
              aria-label={`Remove ${key}`}
              title={`Remove ${key}`}
              onClick={() => put(Object.fromEntries(rows.filter(([k]) => k !== key)))}
            >
              <span className="codicon codicon-close" aria-hidden="true" />
            </button>
          </div>
        ))}
        <div className="afd-keyword-pair afd-edit-only">
          <div className="afd-field">
            <label htmlFor={nameId}>Name</label>
            <input
              id={nameId}
              className="afd-input mono"
              value={newName}
              placeholder={example[0]}
              onChange={(e) => nameBox.change(e.target.value)}
            />
          </div>
          <div className="afd-field">
            <label htmlFor={valueId}>Value</label>
            <input
              id={valueId}
              className="afd-input mono"
              value={newValue}
              placeholder={example[1]}
              onChange={(e) => valueBox.change(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') add();
              }}
            />
          </div>
          <button
            type="button"
            className="button"
            disabled={!newName.trim() || taken}
            title={taken ? `${newName.trim()} is set already: change its value above` : undefined}
            onClick={add}
          >
            Add
          </button>
        </div>
      </fieldset>
    </TypedPart>
  );
}

/** The folds that hold only keywords: what a check does, and what the task is given. */
export function KeywordFolds({ node, save }: { node: FlowNode; save: Save }) {
  const keywords = node.impl?.keywords ?? {};
  const count = (keys: readonly string[]) => keys.filter((k) => keywords[k] !== undefined).length;
  const check = count(['check_mode', 'diff']);
  // Role variables are the role's parameters: `vars` on a role step is refused by the flow check.
  const vars = node.impl?.kind !== 'role';
  const given = count(vars ? ['vars', 'environment'] : ['environment']);
  return (
    <>
      <section className="afd-section" data-keyword-fold="check">
        <Fold
          id="execution-check-diff"
          open={check > 0}
          summary={`Check and diff${check ? ` · ${check} set` : ''}`}
        >
          <Choice
            node={node}
            name="check_mode"
            label="In a check run"
            options={[
              'As the run: reports what it would change',
              'Never changes hosts, in a real run too (check_mode: true)',
              'Runs for real, in a check too: it changes hosts (check_mode: false)',
            ]}
            save={save}
          />
          <Choice
            node={node}
            name="diff"
            label="Show what changed"
            options={[
              'As the run is started',
              'Always show the difference (diff: true)',
              'Never show it (diff: false)',
            ]}
            save={save}
          />
        </Fold>
      </section>
      <section className="afd-section" data-keyword-fold="given">
        <Fold
          id="execution-vars-environment"
          open={given > 0}
          summary={`Variables and environment${given ? ` · ${given} set` : ''}`}
        >
          {vars ? (
            <Pairs
              node={node}
              name="vars"
              title="Variables"
              help="for this task only (vars)"
              example={['ansible_command_timeout', '120']}
              save={save}
            />
          ) : null}
          <Pairs
            node={node}
            name="environment"
            title="Environment"
            help="environment variables of the task on the host"
            example={['HTTPS_PROXY', 'http://proxy.example.com:3128']}
            save={save}
          />
        </Fold>
      </section>
    </>
  );
}
