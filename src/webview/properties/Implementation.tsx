// The Binding tab of a step's Details (mockup 11; AFD-80 for the side panel's width). An unbound
// step starts at Find: a module, role or playbook from the environment's catalog. Once something
// is chosen, Configure comes first (its parameters with input chips), then two folds: Change
// Module (Find again, open by itself while another one is being chosen or the bound one is a
// problem) and About (its docs). Everything here edits the draft, which Details saves as one
// command a moment after the last change (AFD-299).

import { type ReactNode, useEffect, useId, useMemo, useState } from 'react';
import { moduleDocsUrl } from '../../core/catalog/docsLink';
import {
  type BindingDraft,
  type BindKind,
  CHANGE_MODULE_CODES,
  checklist,
  contractTypeOf,
  type FormField,
  formFields,
  isTemplated,
  launchInput,
  paramGroups,
  type RefChoice,
  refChoices,
  stagedNode,
  upstreamNodes,
} from '../../core/catalog/draft';
import { documentedOptions, takesFreeKeys } from '../../core/catalog/freeKeys';
import type { Badge, CatalogOption, SearchHit } from '../../core/catalog/types';
import { bindingTaskText } from '../../core/engine/binding';
import { registerName } from '../../core/flow/dataNames';
import { isBareParam } from '../../core/flow/keywords';
import type { FlowModel } from '../../core/flow/model';
import { repoSetsName } from '../../core/flow/origin';
import { SCRIPT_OPTIONS, SCRIPT_PARAM_NAMES, scriptPathProblem } from '../../core/flow/script';
import {
  DEVICES_INPUT,
  fieldInput,
  type ScriptField,
  scriptFields,
  scriptRuns,
  scriptRunsText,
  withFieldArgument,
  worksInBatches,
} from '../../core/flow/scriptFields';
import type { Contract, ContractField, FlowNode, ImplBinding } from '../../core/flow/types';
import { sameValue, textOfValue, valueOfText } from '../../core/flow/valueText';
import type { CatalogDoc, PlaybookInfo, RoleInfo, ScriptInfo } from '../../core/protocol';
import { checkRun } from '../../core/run/words';
import { run } from '../actions';
import { catalogRequest, type Loaded, useCatalog, useResultFields } from '../catalog';
import { useDetailsReadOnly } from '../details/readOnly';
import { Fold } from '../panels/Fold';
import { useUi } from '../store';
import { ChipField } from './ChipField';
import { ParamPicker } from './ParamPicker';
import { YamlField } from './YamlField';

const BADGE: Record<Badge, { text: string; tone: 'ok' | 'neutral' | 'warn' }> = {
  'check-mode': { text: 'check mode', tone: 'ok' },
  'check-mode-partial': { text: 'check mode: partial', tone: 'warn' },
  'no-check-mode': { text: 'no check mode', tone: 'warn' },
  diff: { text: 'diff', tone: 'ok' },
  'read-only': { text: 'read-only', tone: 'neutral' },
  'other-platform': { text: 'other platform', tone: 'warn' },
  deprecated: { text: 'deprecated', tone: 'warn' },
};

const KINDS: { kind: BindKind; label: string }[] = [
  { kind: 'module', label: 'Module' },
  { kind: 'role', label: 'Role' },
  { kind: 'playbook', label: 'Playbook' },
  { kind: 'script', label: 'Script' },
];

export interface DraftProps {
  node: FlowNode;
  model: FlowModel;
  draft: BindingDraft;
  setDraft(d: BindingDraft): void;
}

/** Parameters shown in Configure beyond the required and set ones, added by the user. */
interface ExtraParams {
  extra: string[];
  addParam(name: string): void;
  /** AFD-296: an added parameter taken away again. */
  removeParam(name: string): void;
}

export function Implementation(props: DraftProps) {
  const { draft } = props;
  // AFD-44: the docs table adds a parameter to Configure as the parameter picker does.
  const [extra, setExtra] = useState<string[]>([]);
  const addParam = (name: string) => {
    if (!extra.includes(name)) setExtra([...extra, name]);
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(
          `[data-param="${name}"] input, [data-param="${name}"] textarea, [data-param="${name}"] select, [data-param="${name}"] [contenteditable]`,
        )
        ?.focus(),
    );
  };
  const removeParam = (name: string) => setExtra(extra.filter((n) => n !== name));
  const doc = useCatalog(
    draft.kind === 'module' && draft.ref ? { op: 'doc', fqcn: draft.ref } : null,
    `doc:${draft.kind}:${draft.ref}`,
  );
  const roles = useCatalog(draft.kind === 'role' ? { op: 'roles' } : null, `roles:${draft.kind}`);
  const playbooks = useCatalog(
    draft.kind === 'playbook' ? { op: 'playbooks' } : null,
    `playbooks:${draft.kind}`,
  );
  // AFD-458: what the script takes, as far as the host can read it.
  const script = useCatalog(
    draft.kind === 'script' && draft.ref ? { op: 'script', path: draft.ref } : null,
    `script:${draft.kind}:${draft.ref}`,
  );
  const role = roles.data?.find((r) => r.name === draft.ref);
  const playbook = playbooks.data?.find((p) => p.path === draft.ref);
  const findings = useUi((s) => s.snapshot?.findings);
  // Expanded, the tab shows its three parts side by side (THREE_COLUMNS_PX): both folds open.
  const wide = useUi((s) => s.expanded);
  const readOnly = useDetailsReadOnly();
  const find = <Find {...props} roles={roles} playbooks={playbooks} />;
  if (!draft.ref)
    return (
      <div className="afd-impl afd-impl-unbound">
        {/* AFS-188: read-only, a search that could not bind anything is not shown. */}
        {readOnly && props.node.type === 'subflow' ? (
          // AFD-388: a subflow runs its own steps; "not bound yet" read as something missing.
          <>
            <p className="muted afd-impl-none" data-subflow-binding>
              A subflow: its steps run in its place, so it needs no module, role or playbook.
            </p>
            <button type="button" onClick={() => useUi.getState().setLevel(props.node.id)}>
              <span className="codicon codicon-arrow-right" aria-hidden="true" /> Open Subflow
            </button>
          </>
        ) : readOnly ? (
          <p className="muted afd-impl-none">Not bound to a module, role or playbook yet.</p>
        ) : (
          <section className="afd-impl-find" aria-label="Find">
            {find}
          </section>
        )}
      </div>
    );
  const { node } = props;
  const what = draft.kind === 'module' ? 'module' : draft.kind;
  // Change Module opens by itself while another one is being chosen (nothing saved yet, or a
  // different ref staged) or the bound one is a problem (not in the environment, removed, moved).
  const changing = node.impl?.kind !== draft.kind || node.impl?.ref !== draft.ref;
  const missing = draft.kind === 'module' && !doc.loading && (!!doc.error || !doc.data);
  const problem = (findings ?? []).some(
    (f) => f.node === node.id && CHANGE_MODULE_CODES.has(f.code),
  );
  return (
    <div className="afd-impl">
      <section className="afd-impl-configure" aria-label="Configure">
        <Configure
          {...props}
          doc={doc.data ?? null}
          docLoading={doc.loading}
          role={role}
          playbook={playbook}
          script={script}
          extra={extra}
          addParam={addParam}
          removeParam={removeParam}
        />
      </section>
      {/* AFS-188: read-only (a disabled fieldset), no Change: it could only be refused. */}
      <section className="afd-impl-find afd-edit-only" aria-label={`Change ${what}`}>
        <Fold
          id="binding-change"
          lazy
          open={wide || changing || missing || problem}
          summary={
            <>
              Change {what} · <span className="mono">{draft.ref}</span>
            </>
          }
        >
          {find}
        </Fold>
      </section>
      <section className="afd-impl-about" aria-label="About">
        <Fold
          id="binding-about"
          open={wide}
          summary={
            <>
              About <span className="mono">{draft.ref}</span>
            </>
          }
        >
          {draft.kind === 'module' ? (
            <ModuleDoc
              {...props}
              doc={doc.data ?? null}
              loading={doc.loading}
              error={doc.error}
              extra={extra}
              addParam={addParam}
              removeParam={removeParam}
            />
          ) : draft.kind === 'role' ? (
            <RoleDoc {...props} role={role} reading={roles.loading} />
          ) : draft.kind === 'script' ? (
            <ScriptDoc path={draft.ref} />
          ) : (
            <PlaybookDoc playbook={playbook} />
          )}
        </Fold>
      </section>
    </div>
  );
}

// ---- Find ---------------------------------------------------------------------------------------

/** AFD-427: namespace.collection.role, as Ansible names a collection's role. */
const ROLE_FQCN = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i;

/** Where a role is from: its folder in the repository, or its collection and version. */
const roleWhere = (r: RoleInfo): string =>
  r.collection ? `collection ${r.collection}${r.version ? ` ${r.version}` : ''}` : r.path;

function Find({
  node,
  draft,
  setDraft,
  roles,
  playbooks,
}: DraftProps & {
  roles: Loaded<RoleInfo[]>;
  playbooks: Loaded<PlaybookInfo[]>;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const status = useUi((s) => s.catalog);
  const suggestion = (node.intent || node.title).trim();
  const q = query.trim() || suggestion;
  const hits = useCatalog(
    draft.kind === 'module' && q ? { op: 'search', query: q, types: ['module'] } : null,
    `search:${draft.kind}:${q}`,
    query ? 200 : 0,
  );
  const choose = (kind: BindKind, ref: string, extra: Partial<BindingDraft> = {}) =>
    setDraft({
      ...draft,
      kind,
      ref,
      params: ref === draft.ref && kind === draft.kind ? draft.params : {},
      register: kind === 'module' || kind === 'script' ? draft.register || registerName(node) : '',
      ...extra,
    });
  // AFD-275: a script is named by its path; it is used on Enter or with the button, not per key.
  // AFD-416: a path the flow cannot run is said here and never staged, so the field stays.
  const [pathProblem, setPathProblem] = useState<string | undefined>();
  const pickScript = () => {
    const path = query.trim();
    if (!path) return;
    const problem = scriptPathProblem(path);
    setPathProblem(problem);
    if (!problem) choose('script', path, path === draft.ref ? {} : { params: {} });
  };
  const filter = query.trim().toLowerCase();
  // AFD-427: a collection's role by its full name, also when the environment's list lacks it (the
  // collection is installed where the flow runs, not here): typed and used, as a script's path is.
  const typedRole =
    draft.kind === 'role' &&
    ROLE_FQCN.test(query.trim()) &&
    !(roles.data ?? []).some((r) => r.name === query.trim())
      ? query.trim()
      : undefined;
  return (
    <>
      <span className="afd-label">Bind to</span>
      <fieldset className="afd-segmented afd-kind" aria-label="Bind to">
        {KINDS.map((k) => (
          <button
            key={k.kind}
            type="button"
            className={draft.kind === k.kind ? 'active' : ''}
            aria-pressed={draft.kind === k.kind}
            onClick={() => draft.kind !== k.kind && choose(k.kind, '')}
          >
            {k.label}
          </button>
        ))}
      </fieldset>
      <label htmlFor={id} className="afd-label">
        {draft.kind === 'module'
          ? 'Search modules'
          : draft.kind === 'role'
            ? 'Filter roles'
            : draft.kind === 'script'
              ? 'Script path in the repository'
              : 'Filter playbooks'}
      </label>
      {draft.kind === 'script' ? (
        <div className="afd-script-path">
          <input
            id={id}
            className="afd-input mono"
            value={query}
            placeholder={draft.ref || 'scripts/check.py'}
            onChange={(e) => {
              setQuery(e.target.value);
              setPathProblem(undefined);
            }}
            aria-invalid={pathProblem ? true : undefined}
            aria-describedby={pathProblem ? `${id}-problem` : undefined}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              pickScript();
            }}
            data-catalog-search
          />
          <button
            type="button"
            className="secondary"
            disabled={!query.trim()}
            onClick={pickScript}
            data-use-script
          >
            Use Script
          </button>
          {pathProblem ? (
            <p id={`${id}-problem`} className="tone-error" role="alert" data-script-problem>
              {pathProblem}
            </p>
          ) : null}
        </div>
      ) : (
        <input
          id={id}
          className="afd-input"
          value={query}
          placeholder={draft.kind === 'module' ? suggestion || 'vlan, restart service…' : ''}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !typedRole) return;
            e.preventDefault();
            choose('role', typedRole);
          }}
          data-catalog-search
        />
      )}
      <div className="afd-chips">
        {status.environment ? (
          <span className="afd-chip afd-ctx">in {status.environment}</span>
        ) : null}
        {(status.platforms ?? []).map((p) => (
          <span key={p} className="afd-chip afd-ctx">
            platform: {p.split('.')[1] ?? p}
          </span>
        ))}
      </div>
      {status.state === 'loading' ? (
        <p className="muted" role="status">
          <span className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />{' '}
          {status.message ?? 'Loading the catalog…'}
        </p>
      ) : null}
      {draft.kind === 'script' ? (
        <p className="muted">
          A shell or Python script from this repository, run through Ansible: on each arriving host,
          or on the controller.
        </p>
      ) : draft.kind === 'module' ? (
        <>
          {!query.trim() && suggestion ? (
            <p className="muted afd-suggested">Suggested from intent: “{suggestion}”</p>
          ) : null}
          {hits.error ? <CatalogError message={hits.error} /> : null}
          {hits.data ? (
            <span className="muted">
              {hits.data.length} results · ranked by node intent, collections in use and platform
            </span>
          ) : null}
          <ul className="afd-results" aria-label="Modules">
            {(hits.data ?? []).map((h) => (
              <li key={h.fqcn}>
                <Hit
                  hit={h}
                  selected={draft.ref === h.fqcn}
                  onPick={() => choose('module', h.fqcn)}
                />
              </li>
            ))}
          </ul>
        </>
      ) : draft.kind === 'role' ? (
        <>
          {roles.error ? <CatalogError message={roles.error} /> : null}
          {roles.loading ? <p className="muted">Reading roles…</p> : null}
          {roles.data && roles.data.length === 0 ? (
            <p className="muted">
              No roles in this repository or in the environment's collections.
            </p>
          ) : null}
          {typedRole ? (
            <p className="muted" data-typed-role>
              <button type="button" className="secondary" onClick={() => choose('role', typedRole)}>
                Use {typedRole}
              </button>{' '}
              It is not among the roles read here: its collection must be installed where the flow
              runs.
            </p>
          ) : null}
          <ul className="afd-results" aria-label="Roles">
            {(roles.data ?? [])
              .filter((r) => !filter || r.name.toLowerCase().includes(filter))
              .map((r) => (
                <li key={r.name}>
                  <button
                    type="button"
                    className={`afd-result${draft.ref === r.name ? ' selected' : ''}`}
                    onClick={() => choose('role', r.name)}
                  >
                    <span className="mono afd-result-name">{r.name}</span>
                    <span className="afd-result-text">
                      {r.entry_points.main?.short_description || roleWhere(r)}
                    </span>
                    <span className="afd-chips">
                      {r.collection ? <span className="afd-badge">collection</span> : null}
                      <span
                        className={`afd-badge tone-${Object.keys(r.entry_points).length ? 'ok' : 'warn'}`}
                      >
                        {Object.keys(r.entry_points).length
                          ? 'argument specs'
                          : 'no argument specs'}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
          </ul>
        </>
      ) : (
        <>
          {playbooks.error ? <CatalogError message={playbooks.error} /> : null}
          {playbooks.data && playbooks.data.length === 0 ? (
            <p className="muted">No playbooks in this repository.</p>
          ) : null}
          <ul className="afd-results" aria-label="Playbooks">
            {(playbooks.data ?? [])
              .filter((p) => !filter || p.path.toLowerCase().includes(filter))
              .map((p) => (
                <li key={p.path}>
                  <button
                    type="button"
                    className={`afd-result${draft.ref === p.path ? ' selected' : ''}`}
                    onClick={() => choose('playbook', p.path)}
                  >
                    <span className="mono afd-result-name">{p.path}</span>
                    <span className="afd-result-text">
                      {p.plays
                        .map((x) => x.name || x.hosts)
                        .filter(Boolean)
                        .join(' · ') || 'no plays'}
                    </span>
                  </button>
                </li>
              ))}
          </ul>
        </>
      )}
    </>
  );
}

function Hit({ hit, selected, onPick }: { hit: SearchHit; selected: boolean; onPick(): void }) {
  return (
    <button
      type="button"
      className={`afd-result${selected ? ' selected' : ''}${hit.dimmed ? ' dimmed' : ''}`}
      onClick={onPick}
      data-hit={hit.fqcn}
      title={hit.match}
    >
      <span className="mono afd-result-name">{hit.fqcn}</span>
      <span className="afd-result-text">{hit.short_description}</span>
      <span className="afd-chips">
        <span className="afd-badge tone-ok">in EE</span>
        {hit.badges.map((b) => (
          <span key={b} className={`afd-badge tone-${BADGE[b].tone}`}>
            {BADGE[b].text}
          </span>
        ))}
      </span>
    </button>
  );
}

function CatalogError({ message }: { message: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="afd-catalog-error" role="alert">
      <p>{message}</p>
      <button
        type="button"
        className="secondary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          catalogRequest({ op: 'rebuild' }).finally(() => setBusy(false));
        }}
      >
        Rebuild Catalog
      </button>
    </div>
  );
}

// ---- About --------------------------------------------------------------------------------------

const PARAMS_SHOWN = 6;

function ModuleDoc({
  draft,
  setDraft,
  node,
  doc,
  loading,
  error,
  extra,
  addParam,
}: DraftProps & ExtraParams & { doc: CatalogDoc | null; loading: boolean; error?: string }) {
  const [all, setAll] = useState(false);
  if (!draft.ref)
    return (
      <p className="muted afd-empty">
        Choose a module to see what it does and how to configure it.
      </p>
    );
  if (error) return <CatalogError message={error} />;
  if (!doc)
    return (
      <p className="muted">
        {loading ? 'Reading the docs…' : `${draft.ref} is not in this environment.`}
      </p>
    );
  const options = Object.entries(doc.options ?? {});
  const shown = all ? options : options.slice(0, PARAMS_SHOWN);
  const inConfigure = new Set([
    ...formFields(doc.options, draft.params).shown.map((f) => f.name),
    ...extra,
  ]);
  const url = moduleDocsUrl(doc.fqcn);
  const outputs = stagedNode(node, draft).outputs ?? {};
  const toggleReturn = (name: string, type: ContractField['type']) => {
    const from = `impl.register.${name}`;
    const on = outputs[name]?.from === from;
    const field: ContractField | null = on ? null : { type, from };
    const next = { ...draft.outputs };
    if (field === null && !node.outputs?.[name]) delete next[name];
    else next[name] = field;
    setDraft({ ...draft, outputs: next });
  };
  return (
    <div className="afd-doc" data-doc={doc.fqcn}>
      {url ? (
        // AFD-311: a new tab, not this frame: docs sites refuse to be framed (a server's pages).
        <a
          href={url}
          className="afd-docs-link"
          target="_blank"
          rel="noopener noreferrer"
          // AFD-334 (AFS-156): named for readers that drop the arrow or read the link out of place.
          aria-label={`Full docs of ${doc.fqcn} (new tab)`}
        >
          Full Docs ↗
        </a>
      ) : null}
      <h3 className="mono">{doc.fqcn}</h3>
      <p>{doc.short_description}</p>
      <div className="afd-chips">
        <span className="afd-badge tone-neutral">
          {doc.collection} {doc.collection_version ?? ''}
        </span>
        <span className="afd-badge tone-ok">in your EE</span>
        {doc.attributes?.check_mode?.support ? (
          <span
            className={`afd-badge tone-${doc.attributes.check_mode.support === 'full' ? 'ok' : 'warn'}`}
          >
            check mode: {doc.attributes.check_mode.support}
          </span>
        ) : null}
        {doc.attributes?.diff_mode?.support ? (
          <span className="afd-badge tone-neutral">
            diff mode: {doc.attributes.diff_mode.support}
          </span>
        ) : null}
        {doc.deprecated ? <span className="afd-badge tone-warn">deprecated</span> : null}
      </div>
      {doc.description ? <p className="afd-doc-text">{doc.description.split('\n')[0]}</p> : null}
      <table className="afd-params">
        <thead>
          <tr>
            <th>Parameter</th>
            <th>Type</th>
            <th>Description</th>
            <th>
              <span className="afd-sr-only">Add</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {shown.map(([name, o]) => (
            <tr key={name}>
              <td className="mono">
                {name}
                {o.required ? <abbr title="required"> *</abbr> : null}
              </td>
              <td className="muted">{o.type}</td>
              <td>
                {o.description.split('\n')[0]}
                <OptionFacts option={o} />
              </td>
              <td>
                <button
                  type="button"
                  className="icon afd-edit-only"
                  aria-label={`Add ${name} to the parameters`}
                  title={inConfigure.has(name) ? `${name} is in Configure` : `Add ${name}`}
                  disabled={inConfigure.has(name)}
                  data-add-param={name}
                  onClick={() => addParam(name)}
                >
                  <span className="codicon codicon-add" aria-hidden="true" />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {options.length > PARAMS_SHOWN ? (
        <button type="button" className="link" onClick={() => setAll(!all)}>
          {all ? 'Show Fewer Parameters' : `Show ${options.length - PARAMS_SHOWN} More Parameters`}
        </button>
      ) : null}
      {doc.returns && Object.keys(doc.returns).length > 0 ? (
        <>
          <h4>Returns · usable as node outputs</h4>
          <div className="afd-chips">
            {Object.entries(doc.returns).map(([name, r]) => {
              const on = outputs[name]?.from === `impl.register.${name}`;
              return (
                <button
                  key={name}
                  type="button"
                  className={`chip-button mono${on ? ' active' : ''}`}
                  aria-pressed={on}
                  title={`${r.description}${on ? ' (node output)' : ' · add as node output'}`}
                  onClick={() => toggleReturn(name, contractTypeOf(r))}
                >
                  {name}
                </button>
              );
            })}
          </div>
        </>
      ) : null}
      {doc.examples ? (
        <>
          <h4>Example from docs</h4>
          <pre className="afd-code">{doc.examples.split('\n\n')[0]?.trim()}</pre>
        </>
      ) : null}
    </div>
  );
}

function OptionFacts({ option }: { option: CatalogOption }) {
  const facts: string[] = [];
  if (option.choices?.length) facts.push(option.choices.map(String).join(' · '));
  if (option.default !== undefined && option.default !== null)
    facts.push(`default ${String(option.default)}`);
  if (option.aliases?.length) facts.push(`alias: ${option.aliases.join(', ')}`);
  return facts.length > 0 ? <span className="muted afd-facts"> {facts.join(', ')}</span> : null;
}

function RoleDoc({
  draft,
  setDraft,
  role,
  reading,
}: DraftProps & { role?: RoleInfo; reading?: boolean }) {
  if (!draft.ref)
    return <p className="muted afd-empty">Choose a role of this repository or of a collection.</p>;
  if (!role && reading) return <p className="muted">Reading {draft.ref}…</p>;
  // AFD-351: the roles are read and this one is not among them: say so, never "Reading" for ever.
  if (!role)
    return (
      <p className="muted" data-role-unread>
        {draft.ref} is not among the roles read from this repository or the environment's
        collections, so its documentation cannot be shown here.
      </p>
    );
  const entries = Object.keys(role.entry_points);
  const entry = String(draft.params.tasks_from ?? 'main');
  const spec = role.entry_points[entry];
  return (
    <div className="afd-doc" data-doc={role.name}>
      <h3 className="mono">{role.name}</h3>
      <p className="muted mono">{roleWhere(role)}</p>
      {entries.length > 1 || role.tasks.length > 1 ? (
        <div className="afd-field">
          <label htmlFor="afd-role-entry">Entry point (tasks_from)</label>
          <select
            id="afd-role-entry"
            value={entry}
            onChange={(e) => {
              const params = { ...draft.params };
              if (e.target.value === 'main') delete params.tasks_from;
              else params.tasks_from = e.target.value;
              setDraft({ ...draft, params });
            }}
          >
            {[...new Set(['main', ...entries, ...role.tasks])].map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {spec ? (
        <>
          <p>{spec.short_description}</p>
          {spec.description ? (
            <p className="afd-doc-text">{spec.description.split('\n')[0]}</p>
          ) : null}
          <table className="afd-params">
            <tbody>
              {Object.entries(spec.options).map(([name, o]) => (
                <tr key={name}>
                  <td className="mono">
                    {name}
                    {o.required ? <abbr title="required"> *</abbr> : null}
                  </td>
                  <td className="muted">{o.type}</td>
                  <td>
                    {o.description.split('\n')[0]}
                    <OptionFacts option={o} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : entry === 'main' && role.defaults && Object.keys(role.defaults).length ? (
        <>
          {/* AFD-432: no spec, so the role's defaults are what can be passed. */}
          <p className="muted" data-role-defaults>
            No argument spec (meta/argument_specs.yml): these are the variables of the role's
            defaults, each optional.
          </p>
          <table className="afd-params">
            <tbody>
              {Object.entries(role.defaults).map(([name, o]) => (
                <tr key={name}>
                  <td className="mono">{name}</td>
                  <td className="muted">{o.type}</td>
                  <td>
                    {o.description.split('\n')[0]}
                    <OptionFacts option={o} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {role.vars?.length ? (
            <p className="muted" data-role-vars>
              Set by the role itself (vars), not to be passed: {role.vars.join(', ')}.
            </p>
          ) : null}
        </>
      ) : (
        <p className="muted">
          This entry point has no argument spec (meta/argument_specs.yml): its variables are
          free-form.
        </p>
      )}
    </div>
  );
}

/**
 * AFD-458: where a script step runs and how often, and the fields its text declares, each added
 * as an input with one press. What is found is an offer: the author confirms, renames or drops it
 * in the Data tab, and adds by hand what the text does not say.
 */
function ScriptTakes({
  impl,
  batches,
  inputs,
  script,
  onAdd,
  onAddDevices,
}: {
  impl: ImplBinding;
  batches: boolean;
  inputs: Contract;
  script?: Loaded<ScriptInfo | null>;
  onAdd(fields: ScriptField[]): void;
  onAddDevices(): void;
}) {
  const runs = scriptRuns(impl);
  const info = script?.data;
  const fields = useMemo(() => (info ? scriptFields(info.text, info.path) : []), [info]);
  const missing = fields.filter((f) => !(f.name in inputs));
  return (
    <div className="afd-script-takes" data-script-takes>
      <p data-script-runs={runs}>{scriptRunsText(impl, batches)}</p>
      {runs === 'controller' ? (
        <p className="muted">
          To run it once for all of them, turn on Run once under Targeting in the Behavior tab.
        </p>
      ) : null}
      {runs === 'once' ? (
        DEVICES_INPUT.name in inputs ? (
          <p className="muted">
            It gets the devices as the list <span className="mono">{DEVICES_INPUT.name}</span>.
          </p>
        ) : (
          <p>
            <button type="button" className="secondary" onClick={onAddDevices} data-add-devices>
              Give It the List of Devices
            </button>{' '}
            <span className="muted">
              adds the input <span className="mono">{DEVICES_INPUT.name}</span>
            </span>
          </p>
        )
      ) : null}
      {script?.loading ? (
        <p className="muted" role="status">
          Reading the script…
        </p>
      ) : script?.data === null ? (
        <p className="muted" data-script-unread>
          The script was not found in the repository: its fields cannot be read. Add inputs by hand.
        </p>
      ) : script?.data ? (
        fields.length === 0 ? (
          <p className="muted" data-script-nofields>
            No fields were found in the script (argparse arguments, keys read from AFD_INPUT). Add
            inputs by hand.
          </p>
        ) : (
          <>
            <div className="afd-script-fields-head">
              <h4>Fields found in the script</h4>
              {missing.length > 1 ? (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => onAdd(missing)}
                  data-add-fields
                >
                  Add All
                </button>
              ) : null}
            </div>
            <ul className="afd-script-fields">
              {fields.map((f) => (
                <li key={f.name} data-script-field={f.name}>
                  <span className="mono">{f.name}</span>{' '}
                  <span className="muted">
                    {f.type}
                    {f.required ? ' · needed' : ''}
                    {f.default !== undefined ? ` · default ${JSON.stringify(f.default)}` : ''}
                    {f.from === 'argument'
                      ? ` · ${f.flag ?? 'argument by position'}`
                      : ' · read from the inputs'}
                    {f.choices ? ` · one of ${f.choices.join(', ')}` : ''}
                  </span>
                  {f.name in inputs ? (
                    <span className="muted afd-script-field-added">an input</span>
                  ) : (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => onAdd([f])}
                      aria-label={`Add ${f.name} as an input`}
                      data-add-field={f.name}
                    >
                      Add
                    </button>
                  )}
                  {f.description ? (
                    <span className="afd-script-field-doc">{f.description}</span>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="muted">
              An added field is an input of this step: say where its value comes from in the Data
              tab.
            </p>
          </>
        )
      ) : null}
    </div>
  );
}

/** AFD-275: what a script step gets and gives, the contract a script author writes to. */
function ScriptDoc({ path }: { path: string }) {
  return (
    <div className="afd-doc" data-doc={path}>
      <h3 className="mono">{path}</h3>
      <ul>
        <li>
          It gets the node's inputs as one JSON object in the{' '}
          <span className="mono">AFD_INPUT</span> environment variable; on the controller also on
          standard input.
        </li>
        <li>
          For outputs it prints one JSON object: each output reads the key of its name. An output
          from <span className="mono">impl.register</span> reads the whole result (rc, stdout,
          stderr).
        </li>
        <li>A non-zero exit code sends the host to failed_hosts.</li>
        <li>
          It reports no change unless the changed_when keyword says so. A check-mode run skips it (
          <span className="mono">AFD_CHECK_MODE</span> says which run it is when the check_mode
          keyword is false).
        </li>
      </ul>
    </div>
  );
}

function PlaybookDoc({ playbook }: { playbook?: PlaybookInfo }) {
  if (!playbook) return <p className="muted afd-empty">Choose a playbook from this repository.</p>;
  return (
    <div className="afd-doc" data-doc={playbook.path}>
      <h3 className="mono">{playbook.path}</h3>
      <p>
        The node imports this playbook with <span className="mono">afd_hosts</span> set to the hosts
        arriving here; hosts still running afterwards leave through ok_hosts. Failures inside it
        stop those hosts.
      </p>
      <ul className="afd-plays">
        {playbook.plays.map((p, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: plays have no identity besides order.
          <li key={i}>
            {p.name ?? 'unnamed play'} <span className="muted mono">hosts: {p.hosts ?? '?'}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- Configure ----------------------------------------------------------------------------------

function Configure({
  node,
  model,
  draft,
  setDraft,
  doc,
  docLoading,
  role,
  playbook,
  script,
  extra,
  addParam,
  removeParam,
}: DraftProps &
  ExtraParams & {
    doc: CatalogDoc | null;
    docLoading?: boolean;
    role?: RoleInfo;
    playbook?: PlaybookInfo;
    script?: Loaded<ScriptInfo | null>;
  }) {
  const staged = stagedNode(node, draft);
  // AFD-340: the repository's variables, when the host read them.
  const vars = useUi((s) => s.lensFacts.vars);
  const words = useUi((s) => s.embed.words);
  // AFD-108 (wave 10: Z1): the fields of upstream module results, offered after a result in @.
  const fieldsByModule = useResultFields(
    upstreamNodes(model, node.id).flatMap((n) =>
      n.impl?.kind === 'module' && n.impl.ref ? [n.impl.ref] : [],
    ),
  );
  const choices = refChoices(model, staged, (step) =>
    step.impl?.ref ? fieldsByModule[step.impl.ref] : undefined,
  );
  // Inserting a chip stages an input and changes a value in one gesture: both see the latest.
  const latest = { current: draft };
  const update = (d: BindingDraft) => {
    latest.current = d;
    setDraft(d);
  };
  const addInput = (c: RefChoice) => {
    if (c.field)
      update({ ...latest.current, inputs: { ...latest.current.inputs, [c.name]: c.field } });
    // AFD-106: the upstream step's result becomes its output now, so this input has a source.
    if (c.expose)
      void run({
        kind: 'setContractField',
        target: c.expose.node,
        side: 'outputs',
        name: c.expose.output,
        field: c.expose.field ?? { type: 'dict', from: 'impl.register' },
      });
  };
  // AFD-443: a parameter asked for at launch: the flow input at once (as an exposed result is),
  // and, staged with the binding, the step input that reads it and the parameter's template.
  const askAtLaunch = (param: string, bare: boolean, name: string, field: ContractField) => {
    const has = model.doc.flow?.inputs?.[name];
    if (!has) void run({ kind: 'setContractField', target: 'flow', side: 'inputs', name, field });
    const d = latest.current;
    update({
      ...d,
      inputs: { ...d.inputs, [name]: { type: has?.type ?? field.type, from: `flow.${name}` } },
      params: { ...d.params, [param]: bare ? name : `{{ ${name} }}` },
    });
  };
  // AFD-458: a field of the script becomes an input of the step and, for an argparse argument,
  // a part of its command line that reads that input: one gesture, as a chip is.
  const addFields = (fields: ScriptField[]) => {
    const d = latest.current;
    const inputs = { ...d.inputs };
    let args = typeof d.params.args === 'string' ? d.params.args : undefined;
    for (const f of fields) {
      inputs[f.name] = fieldInput(f);
      args = withFieldArgument(args, f);
    }
    const params = { ...d.params };
    if (args) params.args = args;
    update({ ...d, inputs, params });
  };
  const setParam = (name: string, value: unknown) => {
    const params = { ...latest.current.params };
    if (value === undefined) delete params[name];
    else params[name] = value;
    update({ ...latest.current, params });
  };
  const entry = String(draft.params.tasks_from ?? 'main');
  const options =
    draft.kind === 'module'
      ? documentedOptions(draft.ref, doc?.options)
      : draft.kind === 'role'
        ? (role?.entry_points[entry]?.options ?? (entry === 'main' ? role?.defaults : undefined))
        : draft.kind === 'script'
          ? SCRIPT_OPTIONS
          : undefined;
  // A script's few params are all shown, set or not.
  const groups = paramGroups(
    options,
    draft.params,
    draft.kind === 'script' ? [...SCRIPT_PARAM_NAMES, ...extra] : extra,
  );
  const optional = [...groups.set, ...groups.added];
  const known = new Set(Object.keys(options ?? {}));
  const free = Object.keys(draft.params).filter((k) => !known.has(k) && k !== 'tasks_from');
  const impl = staged.impl;
  const items = checklist(model, staged, {
    plugin: doc,
    ...(role ? { roleSpec: !!role.entry_points[entry] } : {}),
    playbookTargets: playbook?.plays.some((p) => (p.hosts ?? '').includes('afd_hosts')),
    repoSets: (name) => repoSetsName(model, staged, name, vars),
    checkRun: checkRun(words),
  });
  if (!draft.ref)
    return <p className="muted afd-empty">Configure appears once something is chosen.</p>;
  if (draft.kind === 'module' && !doc && docLoading)
    return <p className="muted">Reading the docs…</p>;
  const fieldProps = { choices, onAddInput: addInput };
  const fields = (list: FormField[], removable = false) =>
    list.map((f) => (
      <ParamField
        key={f.name}
        field={f}
        bare={draft.kind === 'module' && isBareParam(draft.ref, f.name)}
        value={draft.params[f.name]}
        onChange={(v) => setParam(f.name, v)}
        {...(draft.kind === 'module'
          ? {
              ask: {
                flowInputs: model.doc.flow?.inputs ?? {},
                nodeInputs: staged.inputs ?? {},
                onAsk: (name: string, field: ContractField) =>
                  askAtLaunch(f.name, isBareParam(draft.ref, f.name), name, field),
              },
            }
          : {})}
        {...(removable
          ? {
              onRemove: () => {
                setParam(f.name, undefined);
                removeParam(f.name);
              },
            }
          : {})}
        {...fieldProps}
      />
    ));
  return (
    <div className="afd-configure">
      {draft.kind === 'script' && impl ? (
        <ScriptTakes
          impl={impl}
          batches={worksInBatches(model, staged)}
          inputs={staged.inputs ?? {}}
          script={script}
          onAdd={addFields}
          onAddDevices={() =>
            update({
              ...latest.current,
              inputs: { ...latest.current.inputs, [DEVICES_INPUT.name]: DEVICES_INPUT.field },
            })
          }
        />
      ) : null}
      {groups.required.length > 0 ? (
        <div className="afd-param-group" data-param-group="required">
          <h4>Required</h4>
          {fields(groups.required)}
        </div>
      ) : null}
      {optional.length > 0 ? (
        <div className="afd-param-group" data-param-group="optional">
          <h4>Optional</h4>
          {fields(optional, true)}
        </div>
      ) : null}
      {groups.rest.length > 0 ? <ParamPicker fields={groups.rest} onPick={addParam} /> : null}
      {draft.kind === 'script' ? null : draft.kind !== 'module' ||
        !options ||
        takesFreeKeys(draft.ref) ? (
        <FreeVars
          names={free}
          params={draft.params}
          onChange={setParam}
          label={
            draft.kind === 'playbook'
              ? 'Extra vars for the playbook'
              : takesFreeKeys(draft.ref)
                ? 'Facts'
                : 'Variables'
          }
          {...fieldProps}
        />
      ) : null}
      {draft.kind === 'module' || draft.kind === 'script' ? (
        <Register node={node} draft={draft} setDraft={setDraft} />
      ) : null}
      <ul className="afd-checklist" aria-label="Checks">
        {items.map((i) => (
          <li key={i.text} className={`check-${i.state}`}>
            <span
              className={`codicon codicon-${i.state === 'ok' ? 'check' : i.state === 'warn' ? 'warning' : 'circle-large-outline'}`}
              aria-hidden="true"
            />{' '}
            {i.text}
          </li>
        ))}
      </ul>
      {impl ? (
        <>
          <h4>Generated task</h4>
          <pre className="afd-code" data-binding-preview>
            {bindingTaskText(staged, impl)}
          </pre>
        </>
      ) : null}
    </div>
  );
}

function Register({ node, draft, setDraft }: Omit<DraftProps, 'model'>) {
  const id = useId();
  const outputs = stagedNode(node, draft).outputs ?? {};
  const exposed = outputs[draft.register]?.from === 'impl.register';
  const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(draft.register);
  const expose = (on: boolean, name = draft.register) => {
    const next = { ...draft.outputs };
    if (on) next[name] = { type: 'dict', from: 'impl.register' };
    else if (node.outputs?.[name]) next[name] = null;
    else delete next[name];
    return next;
  };
  return (
    <div className="afd-field afd-register">
      <label htmlFor={id}>Register result as</label>
      <input
        id={id}
        className={`afd-input mono${valid ? '' : ' invalid'}`}
        value={draft.register}
        onChange={(e) => {
          const name = e.target.value;
          // An exposed result moves with its name.
          let outputs = draft.outputs;
          if (exposed) {
            outputs = expose(false);
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
              outputs = { ...outputs, [name]: { type: 'dict', from: 'impl.register' } };
          }
          setDraft({ ...draft, register: name, outputs });
        }}
      />
      <label className="afd-check">
        <input
          type="checkbox"
          checked={exposed}
          disabled={!valid}
          onChange={(e) => setDraft({ ...draft, outputs: expose(e.target.checked) })}
        />
        Expose as node output
      </label>
    </div>
  );
}

interface FieldChoices {
  choices: RefChoice[];
  onAddInput(c: RefChoice): void;
}

function ParamField({
  field,
  bare,
  value,
  onChange,
  onRemove,
  ask,
  choices,
  onAddInput,
}: FieldChoices & {
  field: FormField;
  /** AFD-227: Ansible reads the value as a bare expression (assert `that`, debug `var`). */
  bare?: boolean;
  value: unknown;
  onChange(v: unknown): void;
  /** AFD-296: an optional parameter goes back to Add a parameter. */
  onRemove?: () => void;
  /** AFD-443: Ask at launch: the flow's and the step's inputs, and what makes the question. */
  ask?: AskProps;
}) {
  const id = useId();
  const o = field.option;
  const [asking, setAsking] = useState(false);
  // A value that is a template already reads an input: nothing more to ask.
  const askable = !!ask && !isTemplated(value) && !o.suboptions;
  const label = (
    <div className="afd-param-head">
      <label htmlFor={id}>
        <span className="mono">{field.name}</span>
        {field.required ? <abbr title="required"> *</abbr> : null}
      </label>
      {askable && !asking ? (
        <button
          type="button"
          className="link afd-param-ask afd-edit-only"
          data-param-ask={field.name}
          title={`Make ${field.name} a question the run asks when it is launched`}
          onClick={() => setAsking(true)}
        >
          Ask at launch…
        </button>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          className="icon afd-edit-only"
          aria-label={`Remove ${field.name}`}
          title={`Remove ${field.name}`}
          onClick={onRemove}
        >
          <span className="codicon codicon-close" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
  const help = <span className="afd-help">{o.description.split('\n')[0]}</span>;
  const chipProps = { choices, onAddInput, mode: bare ? ('expr' as const) : undefined };
  let control: ReactNode;
  // AFD-443: a select cannot show a template: a parameter that reads an input is a text field.
  switch (
    isTemplated(value) && (field.control === 'bool' || field.control === 'choice')
      ? 'text'
      : field.control
  ) {
    case 'bool':
      control = (
        <select
          id={id}
          value={value === true ? 'true' : value === false ? 'false' : ''}
          onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value === 'true')}
        >
          <option value="">
            {o.default !== undefined ? `default (${String(o.default)})` : 'not set'}
          </option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
      break;
    case 'choice':
      control = (
        <select
          id={id}
          value={value === undefined ? '' : String(value)}
          onChange={(e) =>
            onChange(
              e.target.value === ''
                ? undefined
                : (o.choices ?? []).find((c) => String(c) === e.target.value),
            )
          }
        >
          <option value="">
            {o.default !== undefined ? `default (${String(o.default)})` : 'not set'}
          </option>
          {(o.choices ?? []).map((c) => (
            <option key={String(c)} value={String(c)}>
              {String(c)}
            </option>
          ))}
        </select>
      );
      break;
    case 'list':
      control = (
        <ListField
          id={id}
          name={field.name}
          value={
            Array.isArray(value) ? value.map(String) : value === undefined ? [] : [String(value)]
          }
          onChange={(items) => onChange(items.length > 0 ? items : undefined)}
          {...chipProps}
        />
      );
      break;
    case 'yaml':
      control = <YamlField id={id} typedAs={field.name} value={value} onChange={onChange} />;
      break;
    default:
      // AFD-286: an option of no set type (raw) takes a list or map typed in YAML flow syntax.
      control = untyped(o) ? (
        <ValueText
          id={id}
          label={field.name}
          value={value}
          placeholder={o.default !== undefined ? `default ${String(o.default)}` : undefined}
          onChange={onChange}
          {...chipProps}
        />
      ) : (
        <ChipField
          id={id}
          label={field.name}
          value={value === undefined ? '' : String(value)}
          placeholder={o.default !== undefined ? `default ${String(o.default)}` : undefined}
          onChange={(v) =>
            onChange(
              v === ''
                ? undefined
                : field.control === 'number' && /^-?[0-9]+(\.[0-9]+)?$/.test(v)
                  ? Number(v)
                  : v,
            )
          }
          {...chipProps}
        />
      );
  }
  return (
    <div className="afd-field" data-param={field.name}>
      {label}
      {control}
      {help}
      {ask && asking ? (
        <AskAtLaunch field={field} value={value} ask={ask} onDone={() => setAsking(false)} />
      ) : null}
    </div>
  );
}

interface AskProps {
  flowInputs: Record<string, ContractField>;
  nodeInputs: Record<string, ContractField>;
  onAsk(name: string, field: ContractField): void;
}

/**
 * AFD-443: the form "Ask at launch…" opens under a parameter: the input's name, what it is for
 * and its default, from the module's docs and the value the parameter has now.
 */
function AskAtLaunch({
  field,
  value,
  ask,
  onDone,
}: {
  field: FormField;
  value: unknown;
  ask: AskProps;
  onDone(): void;
}) {
  const id = useId();
  const proposed = launchInput(field, value);
  const [name, setName] = useState(field.name);
  const [description, setDescription] = useState(proposed.description ?? '');
  const [fallback, setFallback] = useState(
    proposed.default === undefined
      ? ''
      : typeof proposed.default === 'string'
        ? proposed.default
        : (textOfValue(proposed.default) ?? JSON.stringify(proposed.default)),
  );
  const existing = ask.flowInputs[name];
  const mine = ask.nodeInputs[name];
  const nameProblem = !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    ? 'A variable name: letters, digits and _'
    : mine && mine.from !== `flow.${name}`
      ? `This step has an input "${name}" that reads ${mine.from ?? 'the host'}: choose another name`
      : undefined;
  const text = fallback.trim();
  const typed = proposed.type === 'string' ? text : valueOfText(text);
  const defaultProblem =
    text === ''
      ? undefined
      : proposed.type === 'integer' && !/^-?[0-9]+$/.test(text)
        ? 'A whole number, or empty'
        : proposed.type === 'boolean' && typeof typed !== 'boolean'
          ? 'true or false, or empty'
          : proposed.type === 'list' && !Array.isArray(typed)
            ? 'A list, such as [a, b], or empty'
            : undefined;
  const submit = () => {
    if (nameProblem || defaultProblem) return;
    ask.onAsk(name, {
      type: proposed.type,
      ...(text === ''
        ? { required: true }
        : { default: proposed.type === 'integer' ? Number(text) : typed }),
      ...(description.trim() ? { description: description.trim() } : {}),
    });
    onDone();
  };
  return (
    <fieldset className="afd-timing-askform" data-param-askform={field.name}>
      <legend>Ask for {field.name} at launch</legend>
      <p className="muted">
        {existing
          ? `The flow already asks for ${name}: this parameter will read it.`
          : 'A flow input, asked for when the flow runs (the launch dialog, an AWX survey), feeds this parameter.'}
      </p>
      <div className="afd-field">
        <label htmlFor={`${id}-name`}>Input name</label>
        <input
          id={`${id}-name`}
          className={`afd-input mono${nameProblem ? ' invalid' : ''}`}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {nameProblem ? <div className="afd-field-error">{nameProblem}</div> : null}
      </div>
      {existing ? null : (
        <>
          <div className="afd-field">
            <label htmlFor={`${id}-description`}>What it is for</label>
            <input
              id={`${id}-description`}
              className="afd-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="afd-field">
            <label htmlFor={`${id}-default`}>Default; empty: required</label>
            <input
              id={`${id}-default`}
              className={`afd-input mono${defaultProblem ? ' invalid' : ''}`}
              value={fallback}
              onChange={(e) => setFallback(e.target.value)}
            />
            {defaultProblem ? <div className="afd-field-error">{defaultProblem}</div> : null}
          </div>
        </>
      )}
      <div className="afd-timing-askform-buttons">
        <button type="button" disabled={!!nameProblem || !!defaultProblem} onClick={submit}>
          Ask at Launch
        </button>
        <button type="button" className="secondary" onClick={onDone}>
          Cancel
        </button>
      </div>
    </fieldset>
  );
}

/** AFD-286: an option whose docs give no type, or `raw`: any YAML value. */
const untyped = (o: CatalogOption) => o.type === undefined || o.type === 'raw' || o.type === 'any';

/** A text, or a list or map short enough for one line: edited in a one-line field. */
const oneLine = (v: unknown) =>
  typeof v === 'string' ||
  ((Array.isArray(v) || (typeof v === 'object' && v !== null)) && textOfValue(v) !== undefined);

/**
 * AFD-286: a one-line value read the way YAML reads it: `[mc, python3]` is a list, `{k: v}` a
 * map, `"[mc, python3]"` the text inside the quotes, `{{ x }}` a template. What was typed stays in
 * the field while it means the stored value, so the caret never jumps.
 */
function ValueText({
  id,
  label,
  value,
  onChange,
  placeholder,
  choices,
  onAddInput,
  mode,
}: FieldChoices & {
  id: string;
  label: string;
  value: unknown;
  onChange(v: unknown): void;
  placeholder?: string;
  mode?: 'template' | 'expr';
}) {
  const [typed, setTyped] = useState<string>();
  const shown =
    typed !== undefined && sameValue(typed === '' ? undefined : valueOfText(typed), value)
      ? typed
      : (textOfValue(value) ?? '');
  return (
    <ChipField
      id={id}
      label={label}
      value={shown}
      placeholder={placeholder}
      onChange={(v) => {
        setTyped(v);
        onChange(v === '' ? undefined : valueOfText(v));
      }}
      choices={choices}
      onAddInput={onAddInput}
      mode={mode}
    />
  );
}

function ListField({
  id,
  name,
  value,
  onChange,
  choices,
  onAddInput,
  mode,
}: FieldChoices & {
  id: string;
  name: string;
  value: string[];
  onChange(v: string[]): void;
  mode?: 'template' | 'expr';
}) {
  // Rows keep empty lines being typed; the value has none.
  const [rows, setRows] = useState<string[]>(value.length > 0 ? value : ['']);
  const key = value.join('\u0000');
  useEffect(() => {
    setRows((r) =>
      r.filter((x) => x !== '').join('\u0000') === key ? r : key ? key.split('\u0000') : [''],
    );
  }, [key]);
  const change = (next: string[]) => {
    setRows(next.length > 0 ? next : ['']);
    onChange(next.filter((r) => r !== ''));
  };
  return (
    <div className="afd-list" id={id}>
      {rows.map((item, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: list items are positional.
        <div key={i} className="afd-list-row">
          <ChipField
            id={`${id}-${i}`}
            label={`${name} ${i + 1}`}
            value={item}
            onChange={(v) => change(rows.map((r, j) => (j === i ? v : r)))}
            choices={choices}
            onAddInput={onAddInput}
            mode={mode}
          />
          {rows.length > 1 ? (
            <button
              type="button"
              className="icon afd-edit-only"
              aria-label={`Remove ${name} ${i + 1}`}
              onClick={() => change(rows.filter((_, j) => j !== i))}
            >
              <span className="codicon codicon-close" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ))}
      <button type="button" className="link afd-edit-only" onClick={() => setRows([...rows, ''])}>
        Add Line
      </button>
    </div>
  );
}

/**
 * Variables for roles without argument specs, extra vars for playbooks and set_fact's facts
 * (free-form). A value that is not a string (a list, a dict, a number) is edited as YAML, so it
 * stays what it is (AFD-222).
 */
function FreeVars({
  names,
  params,
  onChange,
  label,
  choices,
  onAddInput,
}: FieldChoices & {
  names: string[];
  params: Record<string, unknown>;
  onChange(name: string, value: unknown): void;
  label: string;
}) {
  const [name, setName] = useState('');
  const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !(name in params);
  return (
    // AFS-188: read-only and empty, nothing to show.
    <fieldset className={`afd-fieldset afd-freevars${names.length ? '' : ' afd-edit-only'}`}>
      <legend>{label}</legend>
      {names.map((n) => (
        <div key={n} className="afd-list-row" data-param={n}>
          <span className="mono afd-freevar-name">{n}</span>
          {oneLine(params[n]) ? (
            <ValueText
              id={`afd-var-${n}`}
              label={n}
              value={params[n]}
              onChange={(v) => onChange(n, v === undefined ? '' : v)}
              choices={choices}
              onAddInput={onAddInput}
            />
          ) : (
            <YamlField
              id={`afd-var-${n}`}
              typedAs={n}
              value={params[n]}
              rows={1}
              onChange={(v) => onChange(n, v === undefined ? '' : v)}
            />
          )}
          <button
            type="button"
            className="icon afd-edit-only"
            aria-label={`Remove ${n}`}
            onClick={() => onChange(n, undefined)}
          >
            <span className="codicon codicon-close" aria-hidden="true" />
          </button>
        </div>
      ))}
      <div className="afd-list-row afd-edit-only">
        <input
          className="afd-input mono"
          aria-label="New variable name"
          placeholder="variable_name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button
          type="button"
          className="secondary"
          disabled={!valid}
          onClick={() => {
            onChange(name, '');
            setName('');
          }}
        >
          Add
        </button>
      </div>
    </fieldset>
  );
}
