// The launch dialog (AFD-82, wave 8 group B): every input of the run with what it reads as, the
// hosts it will touch and Run, in one place over the canvas, instead of an input box per input and
// a modal (round 1: P4, P8; walkthrough W6, W9, W10). Secret inputs and the vault password live in
// this component's state only: never in the store, the saved state or what `inspect` reports.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { modelOf } from '../../core/flow/model';
import type { ContractType } from '../../core/flow/types';
import { CUT_SHORT_TITLE, type CutShort, cutShort } from '../../core/run/cutShort';
import { impactLines, impactOf } from '../../core/run/impact';
import {
  checkInputs,
  hostNames,
  inputText,
  type LaunchField,
  type LaunchPlan,
  losesSpaces,
  parsedPreview,
  readFields,
  realRunLines,
  realRunQuestion,
} from '../../core/run/launch';
import { checkButton } from '../../core/run/words';
import { send } from '../bus';
import { CONTRACT_TYPE_WORDS } from '../constants';
import { useDialogFocus } from '../focus';
import { useUi } from '../store';
import { stepKeysLine } from './StepBar';

const TYPE_HINT: Record<string, string> = {
  host_list: 'the hosts or groups the run starts on: comma-separated, or a JSON list',
  list: 'items separated by commas, or a JSON list',
  dict: 'key: value lines (YAML) or JSON',
  integer: 'a whole number',
  boolean: 'true or false',
};

/**
 * AFS-232: what the empty field shows: an example, so it does not repeat the help line under it
 * (the host list said what it is twice).
 */
const TYPE_EXAMPLE: Record<string, string> = {
  host_list: 'e.g. edge, core-01',
  list: 'e.g. one, two',
  integer: 'e.g. 10',
};

export function LaunchDialog() {
  const plan = useUi((s) => s.launch);
  // A new plan (opened again, facts changed at Run) starts its fields afresh.
  return plan ? <Dialog key={plan.token} plan={plan} /> : null;
}

function Dialog({ plan }: { plan: LaunchPlan }) {
  const notice = useUi((s) => s.launchNotice);
  const flowErrors = useUi((s) => s.snapshot?.findings.some((f) => f.severity === 'error'));
  const flowDoc = useUi((s) => s.snapshot?.doc);
  const box = useRef<HTMLDivElement>(null);
  const trap = useDialogFocus(box);
  const title = useId();
  const [texts, setTexts] = useState<Record<string, string>>(() =>
    Object.fromEntries(plan.fields.map((f) => [f.name, f.text])),
  );
  const [vault, setVault] = useState('');
  const [problem, setProblem] = useState<{ field: string; text: string } | null>(null);
  // AFD-346: step by step, where the host offers it (chosen by Run Step by Step).
  const [stepped, setStepped] = useState(plan.steps?.on === true);
  // AFD-405 (as the server's Launch page): a web page's debug run with no pause points pauses
  // before the first step whatever the tick says, so the tick stays and says why.
  const [steppedWhy, setSteppedWhy] = useState<string>();
  const real = plan.mode === 'real';
  // AFD-566: Problems says it while the flow is made; who runs it may never have looked there.
  const findings = useUi((s) => s.snapshot?.findings);
  const cut = useMemo(
    () => (flowDoc && findings ? cutShort(modelOf(flowDoc), findings) : []),
    [flowDoc, findings],
  );
  const [cutAgreed, setCutAgreed] = useState(false);

  // The host counts the hosts again when what picks them changes: the host lists, and an input an
  // inventory_target of the flow names (secrets do not pick hosts).
  const uses = useRef(plan.facts?.uses ?? []);
  if (plan.facts) uses.current = plan.facts.uses;
  const picks = (f: LaunchField) =>
    f.type === 'host_list' ||
    (!f.secret && uses.current.some((u) => new RegExp(`\\b${f.name}\\b`).test(u.declared)));
  const targets = JSON.stringify(plan.fields.filter(picks).map((f) => texts[f.name] ?? ''));
  // What the facts on show were read for: until it is what the fields say, nothing is asked about
  // them and a real run waits. One question at a time, so every host's answers come in order.
  const [readFor, setReadFor] = useState(targets);
  const known = useRef(targets);
  const answers = useUi((s) => s.launchAnswers);
  const asked = useRef<{ targets: string; answers: number } | undefined>(undefined);
  const [unread, setUnread] = useState<{ targets: string; error: string }>();
  const reading = targets !== readFor;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `targets` stands for those fields.
  useEffect(() => {
    if (asked.current) {
      if (answers === asked.current.answers) return;
      known.current = asked.current.targets;
      asked.current = undefined;
      setReadFor(known.current);
    }
    if (targets === known.current) return;
    const t = setTimeout(() => {
      // AFD-91: whatever the other fields hold; a host list that does not read says so now,
      // instead of what the dialog said when it opened (round 2: S5).
      const r = checkInputs(
        plan.fields.filter((f) => !f.secret),
        texts,
      );
      if ('inputs' in r) {
        asked.current = { targets, answers };
        send({ type: 'launchCheck', token: plan.token, inputs: r.inputs });
      } else setUnread({ targets, error: r.error });
    }, 400);
    return () => clearTimeout(t);
  }, [targets, answers]);
  const wrong = reading && unread?.targets === targets ? unread.error : undefined;
  const now: LaunchPlan = wrong
    ? { ...plan, facts: undefined, factsError: wrong }
    : reading
      ? { ...plan, facts: undefined, factsError: undefined }
      : plan;

  // AFD-270: a viewer's host decides where a run goes.
  const viewer = useUi((s) => s.viewer);
  const web = useUi((s) => s.viewer || s.hostToolbar);
  const noPoints = useUi((s) => s.pausePoints.length === 0);
  const forced = plan.steps?.debug === true && web && noPoints;
  const pauseFirst = stepped || forced;
  const close = () => {
    send({ type: 'launchCancel', token: plan.token });
    useUi.getState().setLaunch(null);
  };
  // AFD-257: the host opens the switch and then this dialog again, for what the new one answers.
  // AFD-376: it comes back as it was: a Debug dialog stays one, with its tick and the typed fields
  // (secret ones are typed again: they never leave this component).
  const change = (what: 'environment' | 'inventory') => {
    const kept = Object.fromEntries(
      plan.fields.filter((f) => !f.secret).map((f) => [f.name, texts[f.name] ?? '']),
    );
    send({
      type: 'launchSwitch',
      token: plan.token,
      mode: plan.mode,
      what,
      ...(plan.steps ? { step: pauseFirst } : {}),
      ...(plan.steps?.debug ? { debug: true } : {}),
      texts: kept,
    });
    useUi.getState().setLaunch(null);
  };
  const submit = () => {
    // Enter in a field, too: only what the question names is run for real.
    if (now.factsError || (real && reading)) return;
    const r = readFields(plan.fields, texts);
    if ('error' in r) {
      setProblem({ field: r.field, text: r.error });
      document.getElementById(`afd-launch-${r.field}`)?.focus();
      return;
    }
    if (plan.vault && !vault) {
      setProblem({ field: '__vault', text: 'The vault password is needed for this run' });
      document.getElementById('afd-launch-__vault')?.focus();
      return;
    }
    if (real && cut.length && !cutAgreed) {
      setProblem({ field: '__cut', text: 'Tick this to run the flow as it is' });
      document.getElementById('afd-launch-__cut')?.focus();
      return;
    }
    // The canvas switches to Run mode once the run starts (AFD-81).
    useUi.getState().setRunAsked(true);
    send({
      type: 'launchRun',
      token: plan.token,
      inputs: r.inputs,
      ...(plan.vault ? { vaultPassword: vault } : {}),
      // AFD-376: a debug run pauses before the first step only when the tick asks for it.
      ...(plan.steps && pauseFirst ? { step: true } : {}),
      ...(plan.steps?.debug ? { debug: true } : {}),
    });
    setVault('');
    useUi.getState().setLaunch(null);
  };
  // AFD-438: the working copy, checked on Ansible Flow Server with what the dialog holds.
  const onServer = () => {
    const r = readFields(plan.fields, texts);
    if ('error' in r) {
      setProblem({ field: r.field, text: r.error });
      document.getElementById(`afd-launch-${r.field}`)?.focus();
      return;
    }
    send({ type: 'launchServer', token: plan.token, inputs: r.inputs });
    useUi.getState().setLaunch(null);
  };
  // AFD-300: the inputs as typed, kept by the host as an operation; secrets never are.
  const save = () => {
    const shown = plan.fields.filter(
      (f) => !f.secret && !(f.required && (texts[f.name] ?? '').trim() === ''),
    );
    const r = readFields(shown, texts);
    if ('error' in r) {
      setProblem({ field: r.field, text: r.error });
      document.getElementById(`afd-launch-${r.field}`)?.focus();
      return;
    }
    send({ type: 'launchSave', token: plan.token, inputs: r.inputs });
  };
  const words = useUi((s) => s.embed.words);
  // ADR-0040: Run ▾ › Debug: a debug run.
  const debug = plan.steps?.debug === true;
  const runLabel = debug
    ? real
      ? 'Debug for Real'
      : 'Debug'
    : real
      ? 'Run for Real'
      : checkButton(words);
  return (
    <div className="afd-modal-backdrop">
      <div
        ref={box}
        className={`afd-modal afd-launch${real ? ' real' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
        data-launch={plan.mode}
        data-launch-debug={debug ? 'true' : undefined}
        onKeyDown={(e) => {
          trap(e);
          if (e.key === 'Escape') {
            e.stopPropagation();
            close();
          }
        }}
      >
        <h2 id={title}>
          {runLabel}: {plan.flow}
        </h2>
        <p className="muted" data-launch-impact>
          {/* AFD-474: the flow's impact, in the words Ansible Flow Server says it. */}
          {flowDoc
            ? `${real ? 'Not check mode' : 'Check mode'}. ${impactLines(impactOf(flowDoc), real ? 'real' : 'check').join('. ')}.`
            : real
              ? 'Not check mode: bound steps change the devices.'
              : 'Check mode: bound steps report what they would change, where they support it; steps set to run even in a check change hosts.'}{' '}
        </p>
        <p className="muted afd-launch-where">
          Runs in: <span data-launch-environment>{plan.environment}</span>{' '}
          {viewer ? null : (
            <button type="button" className="link" onClick={() => change('environment')}>
              Change
            </button>
          )}
          {plan.inventory ? (
            <>
              {' · '}Inventory: <span data-launch-inventory>{plan.inventory}</span>{' '}
              {viewer ? null : (
                <button type="button" className="link" onClick={() => change('inventory')}>
                  Change
                </button>
              )}
            </>
          ) : null}
        </p>
        {/* The host's "The flow has N errors" refusal is said again below, with links. */}
        {notice && !(flowErrors && notice.startsWith('The flow has ')) ? (
          <p className="afd-launch-notice" role="alert">
            {notice}
          </p>
        ) : null}
        <FlowErrors onGo={close} />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {plan.fields.length === 0 ? <p className="muted">This flow has no inputs.</p> : null}
          {plan.fields.map((f) => (
            <Field
              key={f.name}
              field={f}
              text={texts[f.name] ?? ''}
              groups={f.type === 'host_list' ? plan.groups : []}
              groupHosts={plan.groupHosts}
              origin={plan.origins?.[f.name]}
              problem={problem?.field === f.name ? problem.text : undefined}
              onChange={(text) => {
                setTexts((t) => ({ ...t, [f.name]: text }));
                if (problem?.field === f.name) setProblem(null);
              }}
            />
          ))}
          {plan.vault ? (
            <div className="afd-field">
              <label htmlFor="afd-launch-__vault">Vault password</label>
              <input
                id="afd-launch-__vault"
                className="afd-input"
                type="password"
                autoComplete="off"
                value={vault}
                aria-invalid={problem?.field === '__vault'}
                onChange={(e) => setVault(e.target.value)}
              />
              <span className="afd-help">
                {problem?.field === '__vault'
                  ? problem.text
                  : 'For this run only; never stored or logged.'}
              </span>
            </div>
          ) : null}
          {reading && !wrong ? (
            <p className="afd-launch-facts muted" role="status" data-launch-facts="reading">
              Reading the hosts…
            </p>
          ) : (
            <Facts plan={now} />
          )}
          <RealInCheck plan={plan} />
          <CutShortSteps
            steps={cut}
            onGo={close}
            {...(real
              ? {
                  ask: {
                    agreed: cutAgreed,
                    problem: problem?.field === '__cut' ? problem.text : undefined,
                    onAgree: (on: boolean) => {
                      setCutAgreed(on);
                      if (problem?.field === '__cut') setProblem(null);
                    },
                  },
                }
              : {})}
          />
          {/* AFD-376: the tick stays in view with Run (it hid under the footer below a vault field). */}
          <div className="afd-launch-footer">
            {plan.steps ? (
              <div className="afd-field afd-launch-step">
                <label>
                  <input
                    type="checkbox"
                    checked={pauseFirst}
                    data-launch-step
                    aria-describedby={steppedWhy ? `${title}-step-why` : undefined}
                    onChange={(e) => {
                      const on = e.target.checked;
                      if (!on && forced) {
                        setSteppedWhy(NO_POINTS_WHY);
                        return;
                      }
                      setSteppedWhy(undefined);
                      setStepped(on);
                    }}
                  />{' '}
                  {debug ? 'Pause before the first step' : 'Step by step: pause before each step'}
                </label>
                {steppedWhy ? (
                  <span className="afd-help" id={`${title}-step-why`} role="status">
                    {steppedWhy}
                  </span>
                ) : null}
                <span className="afd-help">
                  {debug
                    ? 'The run pauses at pause points and where a host fails a step; each pause shows the variables of each host.'
                    : null}{' '}
                  {/* AFS-205: the keys of this host (a web page has no F5). AFD-404: a debug run
                      in a web page is driven by the page's own toolbar, whose keys are F5. */}
                  {stepKeysLine(undefined, debug || undefined)}: Step runs the next step, Continue
                  runs on to a pause point, Stop ends the run there.
                </span>
              </div>
            ) : null}
            <div className="afd-modal-actions">
              {plan.canSave ? (
                <button type="button" className="secondary" onClick={save} data-launch-save>
                  Save as Operation…
                </button>
              ) : null}
              {plan.server && !real && !debug ? (
                <button
                  type="button"
                  className="secondary"
                  onClick={onServer}
                  data-launch-server
                  title={
                    plan.server.environment
                      ? `Sends your work and checks it on Ansible Flow Server, in its environment ${plan.server.environment}`
                      : 'Sends your work and checks it on Ansible Flow Server'
                  }
                >
                  Check My Work on Server
                </button>
              ) : null}
              <button type="button" className="secondary" onClick={close}>
                Cancel
              </button>
              <button
                type="submit"
                disabled={!!now.factsError || (real && reading)}
                data-launch-run
              >
                {runLabel}
                {plan.steps && pauseFirst && !debug ? ' Step by Step' : ''}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

/** AFD-405: the server's Launch page says the same. */
export const NO_POINTS_WHY =
  "You have no pause points on this flow: a debug run without them pauses before the first step. Add pause points on the flow's canvas to pause only there.";

/** Errors listed before "and N more". */
const ERRORS_SHOWN = 5;

/**
 * AFD-343: the flow's errors, each a link to its step (the dialog closes and the step is shown):
 * "the flow has 1 error" alone did not say which or where.
 */
function FlowErrors({ onGo }: { onGo: () => void }) {
  const snapshot = useUi((s) => s.snapshot);
  const doc = snapshot?.doc;
  const errors = (snapshot?.findings ?? []).filter((f) => f.severity === 'error');
  if (!doc || errors.length === 0) return null;
  const model = modelOf(doc);
  const shown = errors.slice(0, ERRORS_SHOWN);
  return (
    <div className="afd-launch-errors" data-launch-errors={errors.length}>
      <p>
        The flow has {errors.length} error{errors.length === 1 ? '' : 's'}, so it cannot run until{' '}
        {errors.length === 1 ? 'it is' : 'they are'} fixed:
      </p>
      <ul>
        {shown.map((f, i) => {
          const step = f.node ? model.nodes.get(f.node)?.node : undefined;
          const text = step ? `${step.title}: ${f.brief ?? f.message}` : f.message;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: findings have no id; the list is redrawn whole
            <li key={i}>
              {step && f.node ? (
                <button
                  type="button"
                  className="link"
                  data-launch-error={f.node}
                  title="Close this and show the step"
                  onClick={() => {
                    onGo();
                    useUi.getState().reveal(f.node as string);
                  }}
                >
                  {text}
                </button>
              ) : (
                text
              )}
            </li>
          );
        })}
      </ul>
      {errors.length > shown.length ? (
        <p className="muted">and {errors.length - shown.length} more</p>
      ) : null}
    </div>
  );
}

/** "lab: 4 hosts: lab-rt-11, lab-rt-12, …" for a group's button (AFD-95). */
/** AFD-434: the groups a host field offers before "N more". */
const GROUPS_SHOWN = 12;

function groupTitle(name: string, info: { count: number; hosts: string[] } | undefined): string {
  if (!info) return `Add the inventory group ${name}`;
  const more = info.count > info.hosts.length ? ', …' : '';
  return `${name}: ${info.count} host${info.count === 1 ? '' : 's'}: ${info.hosts.join(', ')}${more}`;
}

function Field({
  field,
  text,
  groups,
  groupHosts,
  problem,
  origin,
  onChange,
}: {
  field: LaunchField;
  text: string;
  groups: string[];
  groupHosts?: LaunchPlan['groupHosts'];
  problem?: string;
  /** AFD-355: where the input goes, as the host says it. */
  origin?: string | undefined;
  onChange(text: string): void;
}) {
  const id = `afd-launch-${field.name}`;
  const type = field.type ?? 'string';
  const hint = TYPE_HINT[type];
  const preview = field.type === 'list' || field.type === 'dict' ? parsedPreview(type, text) : '';
  const words = hostNames(text);
  // AFD-434: a dozen groups at first, the chosen ones always among them; the rest one press away
  // (they were cut off for good, and an inventory with 20 groups could not pick its 13th here).
  const [allGroups, setAllGroups] = useState(false);
  const shownGroups = allGroups
    ? groups
    : groups.filter((g, i) => i < GROUPS_SHOWN || words.includes(g));
  const moreGroups = groups.length - shownGroups.length;
  // AFS-208: the host list's help says what it is; its origin line does not say it again.
  const told =
    type === 'host_list' ? origin?.replace(/^The hosts the run starts on(; |\.?$)/, '') : origin;
  const shownOrigin = told ? `${told.charAt(0).toUpperCase()}${told.slice(1)}` : undefined;
  return (
    <div className="afd-field" data-launch-field={field.name}>
      <label htmlFor={id}>
        {/* AFD-378: the type in the side panel's words (text, host list, yes/no). */}
        <span className="mono">{field.name}</span>{' '}
        <span className="muted" data-launch-type={type}>
          {CONTRACT_TYPE_WORDS[type as ContractType] ?? type}
        </span>
        {field.required ? <abbr title="required"> *</abbr> : null}
      </label>
      {field.type === 'boolean' && !field.secret ? (
        // AFD-355: true or false picked, as the server's launch form does.
        <select
          id={id}
          className="afd-input"
          value={text}
          aria-invalid={!!problem}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">(not set)</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : field.type === 'dict' || (!field.secret && field.text.includes('\n')) ? (
        // AFD-512: a one-line box drops the line ends of a text such as a key file.
        <textarea
          id={id}
          className="afd-input mono"
          rows={3}
          value={text}
          aria-invalid={!!problem}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <input
          id={id}
          className="afd-input"
          type={field.secret ? 'password' : 'text'}
          autoComplete="off"
          spellCheck={false}
          value={text}
          placeholder={field.description ? hint : TYPE_EXAMPLE[type]}
          aria-invalid={!!problem}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {groups.length > 0 ? (
        <fieldset className="afd-chips afd-launch-groups">
          {/* AFD-95: said, not only boxes; each group with its count and hosts (round 2: S2). */}
          <legend className="muted afd-launch-groups-label">
            Inventory groups<span className="afd-sr-only"> for {field.name}</span>
          </legend>
          {shownGroups.map((g) => (
            <button
              key={g}
              type="button"
              className={`chip-button mono${words.includes(g) ? ' active' : ''}`}
              aria-pressed={words.includes(g)}
              title={groupTitle(g, groupHosts?.[g])}
              data-group-hosts={groupHosts?.[g]?.count}
              onClick={() =>
                onChange(
                  inputText(
                    words.includes(g) ? words.filter((w) => w !== g) : [...words, g],
                    'host_list',
                  ),
                )
              }
            >
              {g}
              {groupHosts?.[g] ? (
                <span className="afd-chip-count" aria-hidden="true">
                  {' '}
                  · {groupHosts[g].count}
                </span>
              ) : null}
            </button>
          ))}
          {moreGroups > 0 || (allGroups && groups.length > GROUPS_SHOWN) ? (
            <button
              type="button"
              className="chip-button"
              aria-expanded={allGroups}
              data-launch-groups-more
              onClick={() => setAllGroups(!allGroups)}
            >
              {allGroups ? 'Fewer' : `${moreGroups} more`}
            </button>
          ) : null}
        </fieldset>
      ) : null}
      <span className={`afd-help${problem ? ' tone-warn' : ''}`} data-launch-help>
        {problem ??
          // AFD-95: the input's description (W9) first, then what the text reads as.
          [
            field.description,
            losesSpaces(field, text) ? 'Runs without the spaces around it' : '',
            field.secret
              ? 'Typed hidden; not remembered.'
              : preview ||
                (field.description ? '' : hint ? `${hint[0]?.toUpperCase()}${hint.slice(1)}` : ''),
          ]
            .filter(Boolean)
            .join(' · ')}
      </span>
      {shownOrigin ? (
        <span className="afd-help afd-launch-origin" data-launch-origin={field.name}>
          {shownOrigin}
        </span>
      ) : null}
    </div>
  );
}

/** AFD-566: the steps that can end the run early, each a link to it; a real run asks for a tick. */
function CutShortSteps({
  steps,
  onGo,
  ask,
}: {
  steps: CutShort[];
  onGo: () => void;
  ask?: { agreed: boolean; problem: string | undefined; onAgree: (on: boolean) => void };
}) {
  if (steps.length === 0) return null;
  return (
    <div className="afd-launch-facts tone-warn" data-launch-cut={steps.length}>
      <strong>{CUT_SHORT_TITLE}</strong>
      <ul>
        {steps.map((s) => (
          <li key={`${s.node} ${s.text}`}>
            <button
              type="button"
              className="link"
              title="Close this and show the step"
              onClick={() => {
                onGo();
                useUi.getState().reveal(s.node);
              }}
            >
              {s.title}
            </button>
            : {s.text}
          </li>
        ))}
      </ul>
      {ask ? (
        <div className="afd-field">
          <label>
            <input
              id="afd-launch-__cut"
              type="checkbox"
              checked={ask.agreed}
              aria-invalid={!!ask.problem}
              aria-describedby={ask.problem ? 'afd-launch-__cut-why' : undefined}
              onChange={(e) => ask.onAgree(e.target.checked)}
            />{' '}
            Run it anyway
          </label>
          {ask.problem ? (
            <span className="afd-help tone-warn" id="afd-launch-__cut-why" role="alert">
              {ask.problem}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** What the run will touch, as the inventory says now; a real run's confirmation, in words. */
/**
 * AFD-445: the steps a check run cannot promise for: they, or tasks of their role or playbook, run
 * for real in a check. Named here, beside Run, so a dry run that changes hosts is no surprise.
 */
function RealInCheck({ plan }: { plan: LaunchPlan }) {
  const r = plan.realInCheck;
  if (plan.mode !== 'check' || !r || r.steps.length + r.unchecked.length === 0) return null;
  return (
    <div className="afd-launch-facts tone-warn" role="status" data-launch-real={r.steps.length}>
      {r.steps.length ? (
        <>
          <strong>
            {r.steps.length === 1 ? 'This step changes' : 'These steps change'} hosts in this check
            run too:
          </strong>
          <ul>
            {r.steps.map((s) => (
              <li key={s} className="mono">
                {s}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {r.unchecked.length ? (
        <>
          <span>
            Not known whether{' '}
            {r.unchecked.length === 1 ? 'this step changes' : 'these steps change'} something in
            this check run (one with no reason beside it is not in this repository):
          </span>
          <ul data-launch-unread={r.unchecked.length}>
            {r.unchecked.map((s) => (
              <li key={s} className="mono">
                {s}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

function Facts({ plan }: { plan: LaunchPlan }) {
  if (plan.factsError)
    return (
      <p className="afd-launch-facts tone-warn" role="status" data-launch-facts="error">
        {plan.factsError}
      </p>
    );
  const f = plan.facts;
  if (!f) return null;
  // AFD-405: the line above names the inventory already (and the host's sources here are full
  // paths): said once.
  const lines = realRunLines(f).filter((l) => !(plan.inventory && l.startsWith('Inventory: ')));
  return (
    <div
      className="afd-launch-facts"
      role="status"
      data-launch-facts={plan.mode}
      data-launch-hosts={f.count}
    >
      {plan.mode === 'real' ? <strong>{realRunQuestion(plan.flow, f)}</strong> : null}
      <ul>
        {(plan.mode === 'real' ? lines.slice(1) : lines.slice(1, -2)).map((l) => (
          <li key={l} className={l.startsWith('Production-looking') ? 'tone-warn' : ''}>
            {l}
          </li>
        ))}
      </ul>
    </div>
  );
}
