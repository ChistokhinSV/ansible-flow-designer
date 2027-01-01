// Semantic checks on a flow document. Findings carry YAML paths; the host maps them to ranges.

import type { Path } from '../yaml/parse';
import { successors } from './adjacency';
import { readBackslashes } from './backslashes';
import { fedByBubbling, levelTaken, untaken } from './bubbling';
import { DisabledStepError, withoutDisabled } from './bypass';
import { readsLostAtApproval, secretsCarried } from './carried';
import { idGaps, withIds } from './completeIds';
import { fromRegister, outputVar, registerName, registersResult } from './dataNames';
import {
  enclosing,
  externalVars,
  isFed,
  lacksSource,
  liftOf,
  resolveFrom,
  upstreamNodes,
} from './dataRefs';
import { acceptedAll, acceptedOf, checkWhat } from './decisions';
import { canDisable, disabledBy, disabledIds } from './disabled';
import { numbersWritten } from './document';
import { durationSeconds } from './duration';
import { factSetter, factSource, setFactNames } from './facts';
import { comesBack, limitIsHandled } from './failLimit';
import { resolveFlowOutput } from './flowOutputs';
import { healPlan } from './heal';
import {
  conditionHasBraces,
  eachHostReads,
  exprRefs,
  parseRefs,
  refsIn,
  singleRef,
  templated,
} from './jinja';
import { deadPlaybookPorts, joinProblems, portCarries, runsPlaybook } from './joins';
import {
  BARE_PARAMS,
  BINDING_FIELDS,
  bindingPlace,
  keywordReads,
  lostKeyword,
  SETTINGS,
  strayPlace,
} from './keywords';
import { endsTheRun, runsHiddenTasks } from './lastHosts';
import { maybeInFiles } from './lostInFiles';
import { formatOf } from './migrate';
import { buildModel, type FlowModel, ROOT } from './model';
import { nodeModuleProblem } from './moduleCheck';
import {
  handlersNotifiedBy,
  notifiersOf,
  reaches,
  reportsChange,
  unknownNotifyNames,
} from './notify';
import { openFailPorts } from './openPorts';
import { sharedTarget } from './ownWay';
import { isRollback, undone } from './patterns';
import { reasonsRequired } from './policy';
import { isFailPort, isPortLegal, LEGACY_PORTS, portDirection, portsFor } from './ports';
import { isAsShared } from './refs';
import { rollingObstacles } from './rolling';
import type { SchemaIssue } from './schema';
import { scriptCheck } from './script';
import { oncePerPart, planSegments } from './segments';
import { hasStatus, runtimeKind, statusFor } from './status';
import type { Contract, FlowDocument, FlowNode, PortRef, Ulid } from './types';
import { comparesWholeResult } from './until';
import { varNameProblem, varNameWarning } from './varNames';

export type Severity = 'error' | 'warning' | 'info';

export interface Finding {
  code: string;
  severity: Severity;
  message: string;
  path: Path;
  node?: Ulid;
  port?: string;
  edge?: Ulid;
  /** What the finding is about when a node can have several (a variable name): with the code and
   * the node, what an accepted problem names (AFD-51). */
  subject?: string;
  /** AFD-336: what the node's own Details show: without its name, short, then what to do. */
  brief?: string;
  /** AFD-416: what to do about this finding, where the code's own fix covers several cases. */
  fix?: string;
}

export function pointerToPath(pointer: string): Path {
  if (pointer === '/' || pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'))
    .map((s) => (/^[0-9]+$/.test(s) ? Number(s) : s));
}

function label(node: FlowNode | undefined): string {
  return node ? `"${node.title ?? node.key}"` : 'unknown node';
}

/** A YAML true/false written as a boolean or a word (`yes`, `"false"`). */
function literal(value: unknown, want: boolean): boolean {
  if (typeof value === 'boolean') return value === want;
  if (typeof value !== 'string') return false;
  const word = value.trim().toLowerCase();
  return want ? ['true', 'yes', 'on'].includes(word) : ['false', 'no', 'off'].includes(word);
}

/** AFD-211: a step bound with ignore_errors: true or failed_when: false. */
function ignoresErrors(node: FlowNode | undefined): boolean {
  const kw = node?.impl?.keywords;
  return !!kw && (literal(kw.ignore_errors, true) || literal(kw.failed_when, false));
}

export interface ValidationResult {
  model: FlowModel;
  findings: Finding[];
}

/**
 * AFD-242: a disabled node the hosts cannot pass through. It goes on only when exactly one of its
 * main outputs leads somewhere (core/flow/heal); otherwise the hosts that reach it stop there.
 */
function checkDisabled(model: FlowModel, add: (f: Finding) => void): void {
  for (const id of disabledIds(model)) {
    const entry = model.nodes.get(id);
    if (!entry || disabledBy(model, entry.level)) continue;
    if (!canDisable(entry.node)) {
      add({
        code: 'disabled-not-allowed',
        severity: 'error',
        message: `${label(entry.node)} is a ${entry.node.type} node and cannot be disabled`,
        path: [...entry.path, 'disabled'],
        node: id,
      });
      continue;
    }
    const level = model.levels.get(entry.level);
    const into = (level?.edges ?? []).filter((e) => e?.to?.node === id);
    const parent = level?.parent ? model.nodes.get(level.parent)?.node : undefined;
    const entryStep = parent?.subflow?.boundary?.in === id;
    if (into.length === 0 && !entryStep) continue;
    const plan = healPlan(model, [id]);
    const through =
      plan.wires.length + plan.exits.length + plan.entries.length + plan.passes.length;
    if (through > 0) continue;
    add({
      code: 'disabled-ends-path',
      severity: 'warning',
      message: `${label(entry.node)} is disabled and does not go on to one next step, so the hosts that reach it stop there: wire its main output, or enable it`,
      path: [...entry.path, 'disabled'],
      node: id,
    });
  }
}

export function validateFlow(
  doc: FlowDocument,
  schemaIssues: SchemaIssue[] = [],
): ValidationResult {
  // A file written by hand may lack IDs (AFD-19): each gap is an error, and every other check runs
  // on the flow with the gaps filled, so the rest of the design is checked as usual.
  const gaps = idGaps(doc);
  const checked = gaps.length > 0 ? withIds(doc) : doc;
  const model = buildModel(checked);
  const findings: Finding[] = schemaIssues.map((i) => ({
    code: i.code ?? 'schema',
    severity: 'error',
    message: i.code ? i.message : `Schema: ${i.message}`,
    path: pointerToPath(i.pointer),
  }));
  const add = (f: Finding) => findings.push(f);
  for (const gap of gaps)
    add({
      code: gap.unresolved ? 'unknown-key' : 'missing-id',
      severity: 'error',
      message: gap.unresolved ? gap.message : `${gap.message}: Complete IDs adds it`,
      path: gap.path,
    });

  checkIdentity(model, add);
  checkEdges(model, add);
  checkNodes(model, add);
  checkReferences(model, add);
  checkDecisions(model, add);
  checkUnreachableRollback(model, add);
  checkRecoveryVerified(model, add);
  checkUndoMissing(model, add);
  checkLostReads(model, findings, add);
  checkJoins(model, add);
  checkRunEnd(model, add);
  checkSecretsCarried(model, add);
  checkFailLimit(model, add);
  checkLeavesTogether(model, add);
  checkPlaybookPorts(model, add);
  checkTargets(model, add);
  checkAnnotations(model, add);
  checkVarNames(model, add);
  checkFlowOutputs(model, add);
  checkNumbers(doc, add);
  checkBackslashes(model, add);

  const carries = portCarries(model);
  for (const open of openFailPorts(model)) {
    const entry = model.nodes.get(open.node);
    // AFD-211: a step that ignores its errors fails only where Ansible will not ignore them (an
    // undefined variable, a module that cannot run): still listed, not a warning per step.
    const quiet = open.port === 'failed_hosts' && ignoresErrors(entry?.node);
    add({
      code: 'open-fail-port',
      severity: quiet ? 'info' : 'warning',
      // AFD-72: what happens to the hosts, and the two ways out, in plain words.
      message: quiet
        ? `Open fail port: ${label(entry?.node)} · ${open.port} has nowhere to go; the step ignores errors (ignore_errors or failed_when: false), so only an undefined variable or a module that cannot run fails its hosts`
        : runsPlaybook(entry?.node) && !carries(entry?.node as FlowNode, open.port)
          ? // AFD-560: wiring it would change nothing.
            `Open fail port: ${label(entry?.node)} · ${open.port} of a playbook step: a host that fails inside the playbook stops there and fails the run, and no wire can send it on. Accept… to keep it, or bind a role or modules to handle the failure`
          : `Open fail port: ${label(entry?.node)} · ${open.port} has nowhere to go, so its hosts fail the run. Wire a failure pattern to it, or Accept… to keep it open`,
      path: entry?.path ?? [],
      node: open.node,
      port: open.port,
    });
  }

  checkDisabled(model, add);
  try {
    withoutDisabled(checked);
  } catch (e) {
    if (!(e instanceof DisabledStepError)) throw e;
    add({
      code: 'disabled-not-removed',
      severity: 'error',
      message: e.message,
      path: [...(model.nodes.get(e.node.id)?.path ?? []), 'disabled'],
      node: e.node.id,
    });
  }
  // AFD-242: a disabled node does nothing, so warnings about what it would do (its binding, its
  // open fail ports, its inputs) say nothing useful: only errors and what disabling itself causes.
  const about = new Set(['disabled-ends-path', 'reads-disabled', 'disabled-not-allowed']);
  for (let i = findings.length - 1; i >= 0; i--) {
    const f = findings[i];
    if (f?.node && f.severity !== 'error' && !about.has(f.code) && disabledBy(model, f.node))
      findings.splice(i, 1);
  }

  const ids = new Set(model.nodes.keys());
  for (const id of Object.keys(checked.layout ?? {})) {
    if (!ids.has(id)) {
      add({
        code: 'layout-orphan',
        severity: 'info',
        message: `Layout entry for a node that does not exist: ${id}`,
        path: ['layout', id],
      });
    }
  }
  // AFD-51: warnings accepted with a reason (format 2) stay out of the problems.
  const checks = acceptedAll(checked).filter((a) => a.area === 'check');
  // AFD-184: an accepted check no warning matches hides nothing (a wrong key, or fixed since).
  for (const a of checks) {
    const entry = a.node ? model.nodes.get(a.node) : undefined;
    if (!entry) continue;
    if (
      findings.some(
        (f) => f.severity === 'warning' && f.node === a.node && acceptMatches(a.what, f),
      ) ||
      maybeInFiles(entry.node, a.what.split(':')[0] ?? '')
    )
      continue;
    findings.push({
      code: 'stale-decision',
      severity: 'warning',
      message: `Accepted problem ${a.what} for ${label(entry.node)} matches no warning: it hides nothing (unaccept it, or accept the key the warning shows)`,
      path: ['decisions', a.index],
      node: a.node,
    });
  }
  const kept = checks.length
    ? findings.filter(
        (f) =>
          f.severity !== 'warning' ||
          !checks.some((a) => a.node === f.node && acceptMatches(a.what, f)),
      )
    : findings;
  return { model, findings: kept };
}

/** AFD-560: a playbook step's hosts leave by ok_hosts only, so what other wires lead to never runs. */
function checkPlaybookPorts(model: FlowModel, add: (f: Finding) => void): void {
  for (const { node, port, behind } of deadPlaybookPorts(model)) {
    const why =
      port === 'unchanged'
        ? 'Ansible does not say which hosts a playbook changed, so every host that finishes leaves by ok_hosts'
        : port === 'timeout'
          ? 'Ansible has no timeout for a whole playbook'
          : 'a host that fails inside it stops there, and only hosts that finish go on, by ok_hosts';
    add({
      code: 'playbook-port-unroutable',
      // AFS-572: no error. The rest of such a flow does its work, and a host that fails here fails the
      // run: refusing it stopped nightly jobs that had always run.
      severity: 'warning',
      message: `${label(node)} runs a playbook: ${why}. ${port} never carries a host${behind ? `, so ${label(behind)} never runs by this wire${port === 'unchanged' || port === 'timeout' ? '' : ': the run stops there for that host, and fails'}` : ''}. Take the wire off, or expand the playbook into steps (Expand into Subflow), whose ports carry hosts`,
      path: model.nodes.get(node.id)?.path ?? [],
      node: node.id,
      port,
    });
  }
}

/**
 * AFD-489: an "all" join no host can pass (the steps behind it never run, and the run would still
 * read as a success), and one where hosts can wait for good though nothing failed.
 */
/** AFD-560: where Ansible itself ends the run although other hosts still have work to do. */
function checkRunEnd(model: FlowModel, add: (f: Finding) => void): void {
  for (const { node, path } of model.nodes.values()) {
    const why = endsTheRun(model, node);
    if (!why || disabledBy(model, node.id)) continue;
    add({
      code: 'step-can-end-run',
      severity: 'warning',
      message:
        why === 'playbook'
          ? `${label(node)} runs a playbook: when every host of it fails or is lost there, Ansible ends the whole run, and hosts of other branches get no later step, a rollback included. Expand into Subflow makes steps of it, whose failures keep to their own path; or accept this with a reason`
          : `${label(node)} runs in batches: when every host of a batch is lost as unreachable in its role or task file, Ansible ends the whole run: the batches before and after it, and hosts of other branches, get no later step, a rollback included. Take the batches off, or accept this with a reason`,
      path,
      node: node.id,
    });
  }
}

/** Whether Jinja reads the map with this key: a default, `vars`, or a fact that is set. */
const keyIsRead = (path: Path, node: FlowNode | undefined): boolean =>
  path.includes('default') ||
  (path.includes('keywords') && path.includes('vars') && path.at(-2) !== 'vars') ||
  (path.includes('params') &&
    path.at(-2) !== 'params' &&
    /(^|\.)(set_fact|include_vars)$/.test(node?.impl?.ref ?? ''));

/** A number the flow cannot hold as it is written: the device would get 17 for 17.0. */
function checkNumbers(doc: FlowDocument, add: (f: Finding) => void): void {
  const maps = new Set<string>();
  for (const { path, written, key: isKey } of numbersWritten(doc)) {
    let node: FlowNode | undefined;
    let at: unknown = doc;
    for (const [i, key] of path.entries()) {
      at = (at as Record<string | number, unknown> | undefined)?.[key];
      if (path[i - 1] === 'nodes') node = at as FlowNode;
    }
    if (isKey) {
      const map = path.slice(0, -1);
      // Of a module's own parameters the keys are text for Ansible too; a map of 48 is said once.
      if (!keyIsRead(path, node) || maps.has(map.join())) continue;
      maps.add(map.join());
      add({
        code: 'key-becomes-text',
        severity: 'warning',
        message: `${node ? `${label(node)}: ${map.at(-1)}` : map.slice(-2).join('.')} has the key ${written}, and in a run it is the text '${written}': [${written}] and ${written} in … do not find it. Read it as '${written}', or make the map in a step with "{{ '{${written}: …}' | from_yaml }}"`,
        path,
        ...(node?.id ? { node: node.id } : {}),
      });
      continue;
    }
    add({
      code: 'number-changes',
      severity: 'warning',
      message: `${node ? `${label(node)}: ${path.at(-1)}` : path.slice(-2).join('.')} is written ${written}, and a run gets the number ${String(at)}. Write "${written}" in quotes to give it as it stands, as a text`,
      path,
      ...(node?.id ? { node: node.id } : {}),
    });
  }
}

/** AFD-560: texts whose backslashes a decision, a `when:` and a reader of the flow take differently. */
function checkBackslashes(model: FlowModel, add: (f: Finding) => void): void {
  for (const { node, path } of model.nodes.values()) {
    if (node.type === 'decision' && typeof node.condition === 'string') {
      const { kept, unsure, broken } = readBackslashes(node.condition);
      const say = (message: string) =>
        add({
          code: 'condition-backslash',
          severity: 'warning',
          message: `${label(node)} ${message}`,
          path: [...path, 'condition'],
          node: node.id,
        });
      for (const { written, write } of kept)
        say(
          `keeps the backslashes in ${written} as they stand, as up to version 1.3 (in a regex, \\b is the edge of a word). A when: reads them as control characters. Write ${write}, which reads the same in both`,
        );
      for (const { written } of unsure)
        say(
          `reads the backslash in ${written} as a when: does: with what stands after it, it is a line break or a tab, in a regex also the edge of a word (\\b) or a dot as such (\\.). Up to version 1.3 it was a plain backslash. Where one is meant, write it twice as often; else accept this with a reason`,
        );
      for (const { written } of broken) say(noRegex(written));
    }
    const k = node.impl?.kind === 'playbook' ? undefined : node.impl?.keywords;
    const bare: [Path, unknown][] = [
      ...['when', 'failed_when', 'changed_when'].map((w): [Path, unknown] => [
        ['impl', 'keywords', w],
        k?.[w],
      ]),
      [['settings', 'until'], node.settings?.until],
      ...(node.impl ? [[['impl', 'params'], bareParams(node.impl)] as [Path, unknown]] : []),
    ];
    for (const [at, value] of bare)
      for (const text of [value].flat(2))
        for (const { written, write } of typeof text === 'string' ? readBackslashes(text).kept : [])
          add({
            code: 'when-backslash',
            severity: 'warning',
            message: `${label(node)} ${at.at(-1) === 'params' ? 'test' : at.at(-1)}: Ansible reads the backslashes in ${written} as control characters (\\b is a backspace there, not the edge of a word), so it does not match what it looks like. Write ${write}`,
            path: [...path, ...at],
            node: node.id,
          });
    for (const [at, value] of bare)
      for (const text of [value].flat(2))
        for (const { written } of typeof text === 'string'
          ? readBackslashes(text, true).broken
          : [])
          add({
            code: 'when-backslash',
            severity: 'warning',
            message: `${label(node)} ${at.at(-1) === 'params' ? 'test' : at.at(-1)}: ${noRegex(written)}`,
            path: [...path, ...at],
            node: node.id,
          });
  }
}

/** AFD-560: a regex that gives an error on every host, which up to 1.3 a decision could read. */
const noRegex = (written: string) =>
  `has the regex ${written}, which Ansible cannot read: \\\\ in quotes is one backslash, and in a regex that changes the character after it. Every host that is asked fails. For a plain backslash in a regex write four: '\\\\\\\\'`;

const UNKNOWN_READ = /^(binding|condition|setting)-unknown-var$/;

/**
 * A step reads a value by its bare name, and an approval lies between it and the step that makes
 * the value: a run that waits there goes on without it. Says so in place of "not an input".
 */
function checkLostReads(model: FlowModel, findings: Finding[], add: (f: Finding) => void): void {
  const { lost, facts, groups } = readsLostAtApproval(model);
  for (const f of findings) {
    const reader = f.node ? model.nodes.get(f.node)?.node : undefined;
    const at =
      reader && f.subject && UNKNOWN_READ.test(f.code) && !model.doc.flow?.inputs?.[f.subject]
        ? lost(reader, f.subject)
        : undefined;
    if (!reader || !at) continue;
    f.code = 'value-lost-at-approval';
    f.severity = 'warning';
    f.brief = `Uses ${f.subject}, which "${at.maker.title}" makes before the approval "${at.gate.title}". A run that waits there goes on without it.`;
    f.message = `${label(reader)} reads "${f.subject}", which ${label(at.maker)} makes before ${label(at.gate)}: a run that waits there goes on without it, so the name is undefined there (a fallback, where there is one, is used). Make it an output of ${label(at.maker)} and an input of ${label(reader)}: inputs are carried past an approval`;
  }
  for (const { node, path } of model.nodes.values()) {
    const at = facts(node);
    if (at)
      add({
        code: 'facts-lost-at-approval',
        severity: 'warning',
        message: `${label(node)} reads ${at.name}, which ${label(at.maker)} gathers before ${label(at.gate)}: a run that waits there goes on without gathered facts, unless Ansible keeps a fact cache. Gather them again after ${label(at.gate)}`,
        path,
        node: node.id,
        subject: at.name,
      });
    const made = groups(node);
    if (made)
      add({
        code: 'groups-lost-at-approval',
        severity: 'warning',
        message: `${label(node)} uses "${made.name}", which ${label(made.maker)} adds to the inventory before ${label(made.gate)}: a run that waits there goes on without it, so no host is in that group. Make the group again after ${label(made.gate)}, or decide on an output`,
        path,
        node: node.id,
        subject: made.name,
      });
  }
}

/** A run ends before an approval when a step behind it needs a secret from a step before it. */
function checkSecretsCarried(model: FlowModel, add: (f: Finding) => void): void {
  for (const { node, output, input, reader } of secretsCarried(model)) {
    if (disabledBy(model, node.id) || disabledBy(model, reader.id)) continue;
    add({
      code: 'approval-carries-secret',
      severity: 'warning',
      message: `${label(node)} puts the secret input ${input} in its output ${output}, and ${label(reader)} reads it after an approval: a secret is not kept while a run waits, so the run stops before the approval. Give ${label(reader)} the secret input itself`,
      path: model.nodes.get(node.id)?.path ?? [],
      node: node.id,
      subject: output,
    });
  }
}

/**
 * AFD-562: past max_fail_percentage a run stops at the step only where its failure leads nowhere.
 * Where it is handled every host takes that way, so by a way that comes back the change goes on for
 * hosts the limit was to stop. An any_errors_fatal of a playbook does the same there.
 */
function checkFailLimit(model: FlowModel, add: (f: Finding) => void): void {
  for (const { node, level, path } of model.nodes.values()) {
    const limit = node.settings?.max_fail_percentage;
    checkLimitCounts(node, model.levels.get(level)?.nodes ?? [], path, add);
    if (node.type !== 'task' || node.impl?.kind === 'playbook' || disabledBy(model, node.id))
      continue;
    if (!limitIsHandled(model, node) || (node.origin?.task && limit === 0)) continue;
    if (sharedTarget(node, enclosing(model, level))) continue;
    const back = comesBack(model, node.id);
    if (!back) continue;
    add({
      code: 'fail-limit-goes-on',
      severity: 'warning',
      message: `When more than ${limit}% of the hosts fail at ${label(node)}, every host of it takes failed_hosts, and by it comes to ${label(back)}, where the run goes on as after a success. End that way before ${label(back)} where too many failures must stop the run, or accept this with a reason`,
      path: [...path, 'settings', 'max_fail_percentage'],
      node: node.id,
    });
  }
}

/** AFD-560: a limit where nothing counts the failures, so it never stops anything. */
function checkLimitCounts(
  node: FlowNode,
  beside: readonly FlowNode[],
  path: Path,
  add: (f: Finding) => void,
): void {
  const { settings } = node;
  if (settings?.max_fail_percentage === undefined) return;
  // A subflow with steps: setting-ignored says it.
  if (node.subflow?.nodes?.length) return;
  // On a target of its own the step's result counts, for a playbook too.
  const playbook = node.impl?.kind === 'playbook' && !settings.inventory_target?.trim();
  if (node.type === 'task' && !playbook) return;
  // AFD-562: an earlier import gave every step of an any_errors_fatal play this limit.
  const imported = (n: FlowNode) => n?.origin?.task && n.settings?.max_fail_percentage === 0;
  if (node.type === 'approval' && settings.max_fail_percentage === 0 && beside.some(imported))
    return;
  add({
    code: 'fail-limit-not-counted',
    severity: 'warning',
    message: `${label(node)} has max_fail_percentage ${settings.max_fail_percentage}, which ${
      playbook
        ? 'does nothing for a playbook: its failed and lost hosts stop there, and the others go on, however many fail. Set max_fail_percentage in the plays of the playbook, or import it as steps'
        : `counts the hosts of a step only: on ${/^[ai]/.test(node.type) ? 'an' : 'a'} ${node.type} it does nothing. Set it on ${node.type === 'subflow' ? 'the steps inside' : 'the step that can fail'}`
    }`,
    path: [...path, 'settings', 'max_fail_percentage'],
    node: node.id,
  });
}

const FAIL_PORTS = new Set(['failed_hosts', 'timeout', 'unreachable']);

/**
 * AFD-562: what in a subflow asks for a way per host, while its Inventory target's hosts all go one.
 * An import before `target_mode` made every play on hosts of its own like that, and nothing said so.
 */
function perHost(model: FlowModel, sub: FlowNode, target: string): string | undefined {
  const inputs = model.doc.flow?.inputs ?? {};
  /** A value of the run, so the same for every host. */
  const ofRun = (node: FlowNode, name: string) => {
    const own = node.inputs?.[name];
    return own ? !!own.from?.startsWith('flow.') : name in inputs;
  };
  const steps: FlowNode[] = [];
  const look = (at: FlowNode): string | undefined => {
    const nodes = at.subflow?.nodes ?? [];
    for (const n of nodes) {
      if (n.disabled || n.settings?.inventory_target?.trim()) continue;
      if (n.type === 'decision' && !exprRefs(n.condition ?? '').every((name) => ofRun(n, name)))
        return `${label(n)} decides for the hosts that arrive, not for each host of ${target}`;
      const to = (fail: boolean) =>
        (at.subflow?.edges ?? [])
          .filter((e) => e.from.node === n.id && FAIL_PORTS.has(e.from.port) === fail)
          .map((e) => nodes.find((x) => x.id === e.to.node));
      const goesOn = to(false);
      const rescue = to(true).find(
        (x) => x && (x.type === 'task' || x.type === 'subflow') && !goesOn.includes(x),
      );
      if (rescue) return `when one fails at ${label(n)}, ${label(rescue)} runs on all of them`;
      if (n.subflow?.nodes?.length) {
        const inside = look(n);
        if (inside) return inside;
      } else if (n.type === 'task' || n.type === 'subflow') steps.push(n);
    }
    return undefined;
  };
  const found = look(sub);
  if (found || !steps.some((n) => n.origin?.task)) return found;
  // Drawn steps are documented as one piece of work for the hosts that arrive; a play is not.
  const stops = steps.slice(0, -1).find((n) => !ignoresErrors(n));
  return stops && `when one fails at ${label(stops)}, no host gets the steps behind it`;
}

function checkLeavesTogether(model: FlowModel, add: (f: Finding) => void): void {
  for (const { node, path } of model.nodes.values()) {
    const target = node.settings?.inventory_target?.trim();
    // One host has one way.
    if (!target || target === 'localhost' || node.type !== 'subflow') continue;
    if (node.settings?.target_mode || disabledBy(model, node.id)) continue;
    const why = perHost(model, node, target);
    if (!why) continue;
    add({
      code: 'target-leaves-together',
      severity: 'warning',
      message: `All hosts of ${target} leave ${label(node)} together: ${why}. If it is a play of a playbook, import it again as a new flow, or set target_mode: play here, and each host goes its own way. If all of them are to go together, set target_mode: together`,
      path: [...path, 'settings', 'inventory_target'],
      node: node.id,
    });
  }
}

function checkJoins(model: FlowModel, add: (f: Finding) => void): void {
  for (const { join, kind, wires, onlyFailed } of joinProblems(model)) {
    const from = wires.map((e) => `${label(model.nodes.get(e.from.node)?.node)} · ${e.from.port}`);
    add({
      code: kind === 'never' ? 'join-never-passes' : 'join-holds-hosts',
      // AFS-572: a recovery nobody reaches is said; hosts all went well for, held unseen, is refused.
      severity: kind === 'never' && !onlyFailed ? 'error' : 'warning',
      message:
        kind === 'never'
          ? `No host ever passes ${label(join)}: it waits for every branch, and none can come by ${from.join(' or ')}, so the steps behind it never run`
          : `${label(join)} waits for every branch a host took, and a branch can end elsewhere without a failure: those hosts stop at the join, and the steps behind it do not run for them. Turn on its failed_hosts port and wire it, or set the join to any`,
      path: model.nodes.get(join.id)?.path ?? [],
      node: join.id,
    });
  }
}

/**
 * AFD-184: what an accepted check decision covers: its exact key (`<code>:<subject>`, the port
 * for port warnings), or with the code alone every subject of that code on the node.
 */
export function acceptMatches(what: string, f: Finding): boolean {
  return what === f.code || what === checkWhat(f.code, f.subject ?? f.port);
}

/** AFD-184: the `finding` string an accept op takes for a warning (check:<code>[:<subject>]). */
export function acceptKey(f: Finding): string {
  return `check:${checkWhat(f.code, f.subject ?? f.port)}`;
}

function checkIdentity(model: FlowModel, add: (f: Finding) => void): void {
  const seen = new Map<string, string>();
  const claim = (id: string | undefined, path: Path) => {
    if (!id) return;
    const where = path.join('.');
    const first = seen.get(id);
    if (first !== undefined) {
      add({
        code: 'duplicate-id',
        severity: 'error',
        message: `Duplicate ID ${id} (also at ${first})`,
        path,
      });
    } else {
      seen.set(id, where);
    }
  };
  claim(model.doc.flow?.id, ['flow', 'id']);
  for (const level of model.levels.values()) {
    const keys = new Map<string, number>();
    level.nodes.forEach((n, i) => {
      if (!n) return;
      claim(n.id, [...level.nodesPath, i, 'id']);
      if (keys.has(n.key)) {
        add({
          code: 'duplicate-key',
          severity: 'error',
          message: `Duplicate key "${n.key}" in this level`,
          path: [...level.nodesPath, i, 'key'],
          node: n.id,
        });
      } else {
        keys.set(n.key, i);
      }
    });
    level.edges.forEach((e, i) => {
      claim(e?.id, [...level.edgesPath, i, 'id']);
    });
    // AFD-64: annotations share the ID space (the canvas draws them all), keys are per level.
    const annotationKeys = new Set<string>();
    level.annotations.forEach((a, i) => {
      if (!a) return;
      claim(a.id, [...level.annotationsPath, i, 'id']);
      if (!a.key) return;
      if (annotationKeys.has(a.key))
        add({
          code: 'duplicate-key',
          severity: 'error',
          message: `Duplicate annotation key "${a.key}" in this level`,
          path: [...level.annotationsPath, i, 'key'],
        });
      annotationKeys.add(a.key);
    });
  }
}

/** AFD-64: a Note on a node that is not on its level; annotations in a format 1 file. */
function checkAnnotations(model: FlowModel, add: (f: Finding) => void): void {
  const v2 = formatOf(model.doc) >= 2;
  for (const level of model.levels.values())
    level.annotations.forEach((a, i) => {
      if (!a || typeof a !== 'object') return;
      const path = [...level.annotationsPath, i];
      if (!v2 && i === 0)
        add({
          code: 'annotation-target-missing',
          severity: 'warning',
          message: 'Annotations are format 2: Upgrade Flow Format',
          path: level.annotationsPath,
        });
      if (a.on === undefined) return;
      const target = model.nodes.get(a.on);
      if ((a.kind ?? 'note') !== 'note' || !target || target.level !== level.id)
        add({
          code: 'annotation-target-missing',
          severity: 'warning',
          message:
            (a.kind ?? 'note') !== 'note'
              ? `${a.kind} "${a.key ?? a.id}" is on a node, which only a note can be: Detach it`
              : `Note "${a.key ?? a.id}" is on a node that is not on its level: Detach it, or attach it again`,
          path: [...path, 'on'],
          subject: a.id,
        });
    });
}

function checkEdges(model: FlowModel, add: (f: Finding) => void): void {
  for (const level of model.levels.values()) {
    const used = new Map<string, Ulid>();
    level.edges.forEach((edge, i) => {
      if (!edge?.from || !edge.to) return;
      const path = [...level.edgesPath, i];
      for (const [end, ref] of [
        ['from', edge.from],
        ['to', edge.to],
      ] as const) {
        const target = model.nodes.get(ref.node);
        if (!target) {
          add({
            code: 'edge-missing-node',
            severity: 'error',
            message: `Edge ${end} refers to a node that does not exist: ${ref.node}`,
            path: [...path, end, 'node'],
            edge: edge.id,
          });
          continue;
        }
        if (target.level !== level.id) {
          add({
            code: 'edge-cross-level',
            severity: 'error',
            message: `Edge ${end} ${label(target.node)} is in another level; use the subflow boundary`,
            path: [...path, end, 'node'],
            edge: edge.id,
          });
          continue;
        }
        const expected = end === 'from' ? 'out' : 'in';
        if (!isPortLegal(target.node, ref.port)) {
          add({
            code: 'edge-bad-port',
            severity: 'error',
            message: `${label(target.node)} (${target.node.type}) has no port "${ref.port}"`,
            path: [...path, end, 'port'],
            edge: edge.id,
          });
        } else if (portDirection(ref.port) !== expected) {
          add({
            code: 'edge-direction',
            severity: 'error',
            message: `Edge ${end} uses ${ref.port}, which is an ${portDirection(ref.port)}put port`,
            path: [...path, end, 'port'],
            edge: edge.id,
          });
        } else if (!portsFor(target.node).some((p) => p.name === ref.port)) {
          add({
            code: 'edge-port-not-enabled',
            severity: 'warning',
            message: `Port ${ref.port} of ${label(target.node)} is used but not enabled in ports:`,
            path: [...path, end, 'port'],
            edge: edge.id,
          });
        }
      }
      const fromKey = `${edge.from.node}|${edge.from.port}`;
      if (used.has(fromKey)) {
        add({
          code: 'port-multiple-edges',
          severity: 'error',
          message: `Output port ${edge.from.port} has more than one edge; use a parallel node to fan out`,
          path,
          edge: edge.id,
        });
      } else {
        used.set(fromKey, edge.id);
      }
    });
  }
}

/**
 * AFD-309: a flow output reads a top-level step's output. One of a step before an approval has
 * its value at the end too: a run in parts carries the outputs that are read (AFD-420).
 */
function checkFlowOutputs(model: FlowModel, add: (f: Finding) => void): void {
  for (const [name, field] of Object.entries(model.doc.flow?.outputs ?? {})) {
    const src = resolveFlowOutput(model, field?.from);
    if ('problem' in src) {
      add({
        code: 'flow-output-unresolved',
        severity: 'error',
        message: `Flow output ${name} ${src.problem}`,
        path: ['flow', 'outputs', name, 'from'],
      });
    }
  }
}

/**
 * AFD-160: inputs, outputs and registers become Ansible variables. Only the commands checked
 * their names, so a hand- or AI-written `retry-count` reached a play's vars and Ansible refused the
 * playbook; a host_list named `web-servers` read as `web - servers` in the start pattern.
 */
function checkVarNames(model: FlowModel, add: (f: Finding) => void): void {
  const check = (name: string, path: Path, node?: Ulid) => {
    const problem = varNameProblem(name);
    if (problem) add({ code: 'bad-name', severity: 'error', message: problem, path, node });
    // AFD-512: a skipped step wrote `<function _query at 0x...>` to the device.
    const risk = varNameWarning(name);
    if (risk) add({ code: 'bad-name', severity: 'warning', message: risk, path, node });
  };
  for (const name of Object.keys(model.doc.flow?.inputs ?? {}))
    check(name, ['flow', 'inputs', name]);
  for (const name of Object.keys(model.doc.flow?.outputs ?? {}))
    check(name, ['flow', 'outputs', name]);
  for (const { node, path } of model.nodes.values()) {
    for (const side of ['inputs', 'outputs'] as const)
      for (const name of Object.keys(node[side] ?? {})) check(name, [...path, side, name], node.id);
    const register = node.impl?.register;
    if (typeof register === 'string' && register)
      check(register, [...path, 'impl', 'register'], node.id);
  }
}

function checkNodes(model: FlowModel, add: (f: Finding) => void): void {
  const v2 = formatOf(model.doc) >= 2;
  for (const { node, path, level } of model.nodes.values()) {
    for (const p of node.ports ?? []) {
      if (!isPortLegal(node, p)) {
        add({
          code: 'port-not-supported',
          severity: 'warning',
          message: `${label(node)} (${node.type}) does not support port "${p}"`,
          path: [...path, 'ports'],
          node: node.id,
        });
      }
    }
    // AFD-54: undo and cancelled were never built; the upgrade removes them and their wires.
    for (const [i, port] of (node.ports ?? []).entries()) {
      if (!LEGACY_PORTS.has(port)) continue;
      add({
        code: 'legacy-port',
        severity: 'warning',
        message: `${label(node)}: the ${port} port was never built (${port === 'undo' ? 'Rollback wires explicit undo steps' : 'a cancelled job routes no host'}); ${formatOf(model.doc) >= 2 ? 'remove it and its wires' : 'Upgrade Flow Format removes it and its wires'}`,
        path: [...path, 'ports', i],
        node: node.id,
        port,
      });
    }
    if (
      node.settings?.inventory_target?.trim() &&
      node.type !== 'task' &&
      node.type !== 'subflow'
    ) {
      add({
        code: 'inventory-target-ignored',
        severity: 'warning',
        message: `${label(node)} (${node.type}) runs on the hosts that arrive: inventory_target applies to tasks and subflows only`,
        path: [...path, 'settings', 'inventory_target'],
        node: node.id,
      });
    }
    const hasInner = (node.subflow?.nodes?.length ?? 0) > 0;
    // Format 2 (AFD-52): the AWX template has one set of credentials and one environment.
    if (v2 && (node.settings?.credential || node.settings?.execution_environment))
      add({
        code: 'setting-on-flow',
        severity: 'warning',
        message: `${label(node)}: credential and execution environment belong to the flow in format 2 (its runtime)`,
        path: [...path, 'settings'],
        node: node.id,
      });
    // AFD-61: Re-import flags the steps whose source task is gone; it never deletes them.
    if (node.origin?.gone)
      add({
        code: 'import-gone',
        severity: 'warning',
        message: `${label(node)}: its task (${node.origin.task}) is no longer in the source: delete the step, or keep it as this flow's own`,
        path: [...path, 'origin'],
        node: node.id,
      });
    // AFD-60: a shared subflow is a copy; edits belong in its source flow.
    if (node.ref && !isAsShared(node, node.ref.design))
      add({
        code: 'shared-edited',
        severity: 'warning',
        message: `${label(node)} was changed here since version ${node.ref.version} of ${node.ref.from}: Update brings the source's steps and outputs back (settings, sources and values given to its inputs here stay), Unlink keeps everything as this flow's own`,
        path: [...path, 'subflow'],
        node: node.id,
      });
    if (node.ref && !v2)
      add({
        code: 'shared-edited',
        severity: 'warning',
        message: `${label(node)}: shared subflows are format 2; Upgrade Flow Format`,
        path: [...path, 'ref'],
        node: node.id,
      });
    // AFD-55: a rolling subflow's steps run in one play; some steps need plays of their own.
    if (node.settings?.rolling !== undefined) {
      if (node.type !== 'subflow')
        add({
          code: 'rolling-unsupported',
          severity: 'warning',
          message: `${label(node)}: rolling batches the steps inside a subflow; on a ${node.type} it does nothing (use serial)`,
          path: [...path, 'settings', 'rolling'],
          node: node.id,
        });
      else
        for (const o of rollingObstacles(model, node))
          add({
            code: 'rolling-unsupported',
            severity: 'error',
            message: `${label(node)} cannot roll: ${label(o.node)}: ${o.why}. Its steps run play by play`,
            path: [...path, 'settings', 'rolling'],
            node: o.node.id,
          });
    }
    // Format 2 (AFD-52): `handler` is called purpose, so it is not read as an Ansible handler.
    if (v2 && node.handler !== undefined)
      add({
        code: 'renamed-field',
        severity: 'warning',
        message: `${label(node)}: handler is called purpose in format 2`,
        path: [...path, 'handler'],
        node: node.id,
      });
    // Format 2 (AFD-52): become_user is a setting, which a subflow passes to its steps.
    if (v2 && node.impl?.keywords && 'become_user' in node.impl.keywords)
      add({
        code: 'keyword-is-setting',
        severity: 'warning',
        message: `${label(node)}: become_user is a setting in format 2 (Execution › Privilege)`,
        path: [...path, 'impl', 'keywords', 'become_user'],
        node: node.id,
      });
    // Format 2 (AFD-50): the status is the one the content gives; a hand edit can still disagree.
    if (v2 && hasStatus(node)) {
      const have = node.status ?? 'draft';
      const want = statusFor(model.doc, node);
      if (have === 'tested' && !node.tested)
        add({
          code: 'tested-without-record',
          severity: 'warning',
          message: `${label(node)} is tested but has no record of the run or the reason`,
          path: [...path, 'status'],
          node: node.id,
        });
      else if (have !== want)
        add({
          code: 'status-out-of-step',
          severity: 'info',
          message: `${label(node)} is ${have}, but what it has makes it ${want}`,
          path: [...path, 'status'],
          node: node.id,
        });
    }
    if (
      !v2 &&
      (node.status === 'implemented' || node.status === 'tested') &&
      !node.impl &&
      !hasInner
    ) {
      add({
        code: 'status-overclaim',
        severity: 'warning',
        message: `${label(node)} is ${node.status} but has no implementation binding`,
        path: [...path, 'status'],
        node: node.id,
      });
    }
    if (
      !v2 &&
      node.status === 'specified' &&
      Object.keys(node.inputs ?? {}).length + Object.keys(node.outputs ?? {}).length === 0
    ) {
      add({
        code: 'status-overclaim',
        severity: 'warning',
        message: `${label(node)} is specified but declares no inputs or outputs`,
        path: [...path, 'status'],
        node: node.id,
      });
    }
    for (const [name, field] of Object.entries(node.inputs ?? {})) {
      if (field?.type === 'host_list') {
        add({
          code: 'host-list-input',
          severity: 'info',
          message: `Input "${name}" of ${label(node)}: the hosts arriving on "in" are the targets; this host_list is informational`,
          path: [...path, 'inputs', name],
          node: node.id,
        });
      }
    }
    // AFD-494: such a step is a play Ansible skips whole, with the tasks that send its hosts on.
    if (!hasInner && Array.isArray(node.settings?.tags) && node.settings.tags.includes('never'))
      add({
        code: 'tag-never',
        severity: 'warning',
        message: `${label(node)} has the tag "never": Ansible skips it, and its hosts go no further, so the steps behind it do not run and the run still ends without an error. Take the tag off, or disable the step to pass it by`,
        path: [...path, 'settings', 'tags'],
        node: node.id,
      });
    if (node.type === 'approval') checkApprovalSplit(model, node, level, path, add);
    checkEnginePorts(node, path, hasInner, add);
  }
}

/** Ports the Option A engine cannot drive for this node (ADR-0009, M3 spike). */
function checkEnginePorts(
  node: FlowNode,
  path: Path,
  hasInner: boolean,
  add: (f: Finding) => void,
): void {
  if (node.type !== 'task' && node.type !== 'subflow') return;
  const enabled = new Set(portsFor(node).map((p) => p.name));
  if (runsHiddenTasks(node.impl) && !hasInner) {
    const what = node.impl?.kind === 'role' ? 'role' : 'task file';
    for (const port of ['unreachable', 'unchanged']) {
      if (!enabled.has(port)) continue;
      add({
        code: 'port-role-unroutable',
        severity: 'warning',
        message:
          port === 'unreachable'
            ? `${label(node)} runs a ${what}: hosts that become unreachable inside it drop out of the run and cannot take "unreachable". Put the connecting step in its own module node or a subflow`
            : `${label(node)} runs a ${what}: Ansible gives no per-host "changed" for a ${what}, so "unchanged" never fires`,
        path: [...path, 'ports'],
        node: node.id,
        port,
      });
    }
  }
  // AFD-103: a timeout codegen cannot read is left out of the task without a word. AFD-112: a
  // template is read at run time (an approval's: checkTimingInputs).
  const timeout = node.settings?.timeout;
  if (
    !hasInner &&
    timeout !== undefined &&
    String(timeout).trim() &&
    !templated(timeout) &&
    durationSeconds(timeout) === undefined
  ) {
    add({
      code: 'timeout-unreadable',
      severity: 'warning',
      message: `${label(node)} timeout "${timeout}" is not a duration (30s, 15m, 1h30m), so the step runs without one`,
      path: [...path, 'settings', 'timeout'],
      node: node.id,
    });
  }
  if (!hasInner) checkTimeLimit(node, path, add);
  if (enabled.has('timeout') && !hasInner && !node.settings?.timeout) {
    add({
      code: 'timeout-without-setting',
      severity: 'warning',
      message: `${label(node)} enables "timeout" but sets no settings.timeout, so it never fires`,
      path: [...path, 'ports'],
      node: node.id,
      port: 'timeout',
    });
  }
}

/** Ansible's modules that run what they are given, for as long as it takes. */
const RUNS_COMMAND =
  /^((ansible\.(builtin|legacy)\.)?(command|shell|raw|script|expect)|ansible\.windows\.win_(command|shell)|win_(command|shell))$/;

const BINDINGS: [part: 'impl' | 'undo' | 'subflow', fields: readonly string[]][] = [
  ['impl', BINDING_FIELDS],
  ['undo', BINDING_FIELDS],
  ['subflow', ['nodes', 'edges', 'annotations', 'layout', 'boundary']],
];

/** AFD-557: fields of a binding nothing reads: a guard lost this way changes what runs, and where. */
function checkBindingFields(node: FlowNode, path: Path, add: (f: Finding) => void): void {
  for (const [part, fields] of BINDINGS) {
    const binding = node[part] as unknown;
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) continue;
    for (const key of Object.keys(binding)) {
      if (fields.includes(key)) continue;
      const found = bindingPlace(key, part);
      const place =
        part === 'subflow' && found?.startsWith('impl.')
          ? `${found} of the steps it is meant for`
          : found;
      add({
        code: 'binding-field-ignored',
        severity:
          place && lostKeyword(key, (binding as Record<string, unknown>)[key])
            ? 'error'
            : 'warning',
        message: place
          ? `${label(node)}: ${part}.${key} is not read, so the step runs without it. Use ${place}`
          : `${label(node)}: ${part} has no field "${key}", so it does nothing`,
        path: [...path, part, key],
        node: node.id,
        subject: `${part}.${key}`,
      });
    }
  }
}

/** AFD-557: the same for inputs and outputs, where an unknown field only does nothing. */
function checkContractFields(
  owner: string,
  of: { inputs?: Contract; outputs?: Contract } | undefined,
  path: Path,
  node: Ulid | undefined,
  add: (f: Finding) => void,
): void {
  for (const side of ['inputs', 'outputs'] as const)
    for (const [name, field] of Object.entries(of?.[side] ?? {})) {
      if (!field || typeof field !== 'object' || Array.isArray(field)) continue;
      for (const key of Object.keys(field))
        if (!CONTRACT_FIELDS.includes(key))
          add({
            code: 'contract-field-ignored',
            severity: 'warning',
            message: `${owner}: ${side}.${name} has no field "${key}", so it does nothing. It takes ${CONTRACT_FIELDS.join(', ')}`,
            path: [...path, side, name, key],
            ...(node ? { node } : {}),
            subject: `${side}.${name}.${key}`,
          });
    }
}

const CONTRACT_FIELDS: readonly string[] = [
  'type',
  'required',
  'default',
  'from',
  'optional',
  'targets',
  'description',
  'secret',
];

/** The settings only a step's own play or task reads. */
const OF_STEPS = /^(max_fail_percentage|timeout|retries|delay|until)$/;

/** AFD-517: fields of settings nothing reads. A keyword in the wrong place is an error. */
function checkSettings(node: FlowNode, path: Path, add: (f: Finding) => void): void {
  const { settings } = node;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
  for (const key of Object.keys(settings)) {
    // AFD-560: a subflow is no step of its own: a limit written on it held nothing back, unsaid.
    if (key === 'serial' && settings.rolling === undefined && node.subflow?.nodes?.length)
      add({
        code: 'setting-ignored',
        severity: 'warning',
        message: `${label(node)}: settings.serial does nothing on a subflow, so all hosts go through it together. Use Rolling batch (settings.rolling)`,
        path: [...path, 'settings', key],
        node: node.id,
        subject: key,
      });
    if (OF_STEPS.test(key) && node.subflow?.nodes?.length)
      add({
        code: 'setting-ignored',
        severity: 'warning',
        message: `${label(node)}: settings.${key} does nothing on a subflow. Set it on the steps inside${settings.rolling !== undefined && key.startsWith('max') ? ', and take rolling out: a rolling subflow starts its next batch whatever failed' : ''}`,
        path: [...path, 'settings', key],
        node: node.id,
        subject: key,
      });
    if (SETTINGS.includes(key)) continue;
    const place = strayPlace(key);
    const where =
      place && node.type !== 'task' && place.startsWith('impl.')
        ? `${place} of the steps it is meant for`
        : place;
    add({
      code: 'setting-ignored',
      severity:
        place && lostKeyword(key, settings[key as keyof typeof settings]) ? 'error' : 'warning',
      message: where
        ? `${label(node)}: settings.${key} is not read, so the step runs without it. Use ${where}`
        : `${label(node)}: settings has no field "${key}", so it does nothing`,
      path: [...path, 'settings', key],
      node: node.id,
      subject: key,
    });
  }
}

/**
 * AFD-513: at a timeout Ansible stops waiting, not the command (measured over SSH, su and local on
 * 2.19 to 2.21). It tries no more, but a rollback or the next item of a loop starts beside it. A
 * script step over plain SSH is stopped (engine/binding.ts), and `async` ends its own job.
 */
function checkTimeLimit(node: FlowNode, path: Path, add: (f: Finding) => void): void {
  const { impl, settings } = node;
  if (node.type !== 'task' || !impl) return;
  const timed = templated(settings?.timeout) || !!durationSeconds(settings?.timeout);
  if (impl.kind === 'playbook' || impl.kind === 'role') {
    const lost = [
      ...(timed && impl.kind === 'playbook' ? ['timeout'] : []),
      ...(settings?.retries ? ['retries'] : []),
    ];
    for (const key of lost)
      add({
        code: 'timing-not-applied',
        severity: 'warning',
        message: `${label(node)} runs a ${impl.kind}: Ansible has no ${key} for a whole ${impl.kind}, so this setting does nothing`,
        path: [...path, 'settings', key],
        node: node.id,
        subject: key,
      });
    return;
  }
  if (!timed) return;
  const keywords = (impl.keywords ?? {}) as Record<string, unknown>;
  const params: Record<string, unknown> =
    impl.params && typeof impl.params === 'object' ? { ...impl.params } : { cmd: impl.params };
  let why: string | undefined;
  if (impl.kind === 'script') {
    const vars = (keywords.vars ?? {}) as Record<string, unknown>;
    if (params.run_on === 'controller') why = 'on the controller';
    else if (keywords.delegate_to !== undefined) why = 'on a delegated host';
    else if (
      keywords.become_method !== undefined &&
      !/^(ansible\.builtin\.)?sudo$/.test(String(keywords.become_method))
    )
      why = `with become method ${keywords.become_method}`;
    else if (
      keywords.connection !== undefined &&
      !/^((ansible\.builtin\.)?ssh|smart)$/.test(String(keywords.connection))
    )
      why = `over connection ${keywords.connection}`;
    else if (vars.ansible_ssh_use_tty !== undefined) why = 'with ansible_ssh_use_tty set';
  } else if (RUNS_COMMAND.test(impl.ref.trim())) {
    const text = [params._raw_params, params.cmd, params.argv, params.command].flat().join(' ');
    // One with a limit of its own ends: coreutils' timeout, or an async job.
    if (!keywords.async && !/(^|[\s;&|])timeout\s/.test(text)) why = 'on the device';
  }
  if (why)
    add({
      code: 'timeout-goes-on',
      severity: 'warning',
      message: `${label(node)}: at its timeout Ansible stops waiting, but what it started goes on ${why}, beside the steps that follow and the next item of a loop. Give it a time limit of its own`,
      path: [...path, 'settings', 'timeout'],
      node: node.id,
    });
}

function checkTargets(model: FlowModel, add: (f: Finding) => void): void {
  // A list default that is a string (default: edge) is joined letter by letter (AFD-27).
  for (const [name, f] of Object.entries(model.doc.flow?.inputs ?? {}))
    if ((f?.type === 'host_list' || f?.type === 'list') && typeof f.default === 'string')
      add({
        code: 'input-default-type',
        severity: 'warning',
        message: `Flow input ${name} is a ${f.type} but its default is the string "${f.default}": write it as a list, [${f.default}]`,
        path: ['flow', 'inputs', name, 'default'],
      });
  const inputs = Object.values(model.doc.flow?.inputs ?? {});
  if (inputs.some((f) => f?.type === 'host_list')) return;
  add({
    code: 'no-targets',
    severity: 'warning',
    message: 'The flow has no host_list input, so start has no hosts and no code can be generated',
    path: ['flow', 'inputs'],
  });
}

function checkApprovalSplit(
  model: FlowModel,
  node: FlowNode,
  levelId: string,
  path: Path,
  add: (f: Finding) => void,
): void {
  const edges = model.levels.get(levelId)?.edges ?? [];
  const target = (port: string) =>
    edges.find((e) => e?.from?.node === node.id && e.from.port === port)?.to.node;
  const rejected = target('rejected');
  const timeout = target('timeout');
  if (rejected && timeout && rejected !== timeout) {
    add({
      code: 'approval-split',
      severity: 'warning',
      message: `${label(node)}: AWX cannot tell rejected from timeout; both follow one failure path`,
      path,
      node: node.id,
    });
  }
}

/** Variables every task can read: Ansible's magic and connection variables, loop items, omit. */
export const MAGIC_VARS =
  /^(ansible_[a-z0-9_]*|inventory_hostname(_short)?|inventory_dir|inventory_file|hostvars|groups|group_names|play_hosts|playbook_dir|role_path|role_name|omit|item|ansible_loop_var|lookup|query|q|now|range|dict|namespace|loop|afd_[a-z0-9_]*|awx_[a-z0-9_]*|tower_[a-z0-9_]*)$/;

export function bareParams(impl: NonNullable<FlowNode['impl']>): unknown[] {
  if (impl.kind !== 'module') return [];
  const short = impl.ref.replace(/^ansible\.(builtin|legacy)\./, '');
  return (BARE_PARAMS[short] ?? []).map((k) => impl.params?.[k]).filter((v) => v !== undefined);
}

/**
 * Where a name a node reads could come from, as the fix (AFD-21): the enclosing subflow's input, an
 * upstream output, or an output of a step inside an upstream subflow (which the tools lift).
 */
function hintFor(model: FlowModel, node: FlowNode, level: string, name: string): string {
  for (const sub of enclosing(model, level))
    if (sub.inputs && name in sub.inputs)
      return `; subflow ${sub.key} has it as an input: add input ${name} (from: ${sub.key}.${name})`;
  const upstream = upstreamNodes(model, node.id);
  for (const up of upstream)
    if (up.outputs && name in up.outputs) return `; add input ${name} (from: ${up.key}.${name})`;
  // AFD-287: a fact an earlier step sets with set_fact, not declared as its output yet.
  const setter = factSetter(model, node, name);
  if (setter)
    return `; "${setter.title}" sets it (set_fact): use it as an input (quick fix, or the @ picker), which makes it an output there`;
  const inside = (sub: FlowNode, path: string): string | undefined => {
    for (const step of sub.subflow?.nodes ?? []) {
      if (!step?.key) continue;
      if (step.outputs && name in step.outputs) return `${path}/${step.key}`;
      const deeper = step.subflow ? inside(step, `${path}/${step.key}`) : undefined;
      if (deeper) return deeper;
    }
    return undefined;
  };
  for (const up of upstream) {
    const at = up.type === 'subflow' ? inside(up, up.key) : undefined;
    if (at)
      return `; ${at} sets it: add input ${name} from ${at}.${name} with the AI tools or the @ picker, which lift it to ${up.key}`;
  }
  return '';
}

/**
 * AFD-336: an unknown variable in the step's own words. A one-click fix (Add as input) goes with
 * it; a fact set inside an earlier subflow is lifted by it too (AFD-343).
 */
function unknownBrief(
  model: FlowModel,
  node: FlowNode,
  name: string,
  flow: boolean,
  optional: boolean,
): string {
  if (flow)
    return `Uses flow input ${name} directly. Add it as an input to show where it comes from.`;
  if (optional) return `Uses ${name} only with a fallback, which is fine when nothing sets it.`;
  const source = factSource(model, node, name);
  if (source?.how === 'inside')
    return `Uses ${name}, which is not an input. "${source.inner.title}" inside "${source.node.title}" sets it.`;
  return `Uses ${name}, which is not an input.`;
}

/**
 * Binding parameters read node inputs (chips, D-26). A read of anything else works only by luck
 * (a flow extra var, another node's fact), and the design does not show the data dependency.
 * Bare expressions (assert `that`) are read too (AFD-21).
 */
function checkBindingVars(
  model: FlowModel,
  node: FlowNode,
  level: string,
  path: Path,
  flowInputs: Set<string>,
  external: Set<string>,
  add: (f: Finding) => void,
): void {
  const impl = node.impl;
  if (!impl) return;
  const inputs = new Set(Object.keys(node.inputs ?? {}));
  // Task keywords read inputs too (AFD-26); loop variables and task vars are their own names, and
  // changed_when / failed_when may read the step's result.
  const kw = keywordReads(impl);
  const known = new Set([
    ...kw.own,
    ...(registersResult(impl) ? [registerName(node)] : []),
    ...setFactNames(impl),
    ...external,
  ]);
  const reads: [Set<string>, Path][] = [
    [
      new Set([...refsIn(impl.params ?? {}), ...exprRefs(bareParams(impl))]),
      [...path, 'impl', 'params'],
    ],
    [new Set([...kw.templated, ...kw.bare]), [...path, 'impl', 'keywords']],
  ];
  const reported = new Set<string>();
  const bindingText = JSON.stringify([impl.params ?? {}, impl.keywords ?? {}]);
  // AFD-360: in an assert's `that`, "x is defined" is the test, not a fallback: with nothing to
  // set x, the assert fails on every host.
  const asserted = new Set(
    impl.kind === 'module' &&
      /^(ansible\.(builtin|legacy)\.)?assert$/.test(impl.ref) &&
      impl.params?.that !== undefined
      ? exprRefs([impl.params.that])
      : [],
  );
  for (const [read, where] of reads)
    for (const name of read) {
      if (inputs.has(name) || known.has(name) || MAGIC_VARS.test(name) || reported.has(name))
        continue;
      reported.add(name);
      const flow = flowInputs.has(name);
      // AFD-185: a value read only with a fallback (| default, is defined) cannot fail the task.
      const tested = asserted.has(name) && onlyGuarded(bindingText, name);
      const optional = !flow && !tested && onlyGuarded(bindingText, name);
      add({
        code: 'binding-unknown-var',
        severity: flow || optional ? 'info' : 'warning',
        brief: unknownBrief(model, node, name, flow, optional),
        message: flow
          ? `${label(node)} reads flow input "${name}" directly: add it as a node input (from: flow.${name}) to show the dependency`
          : tested
            ? `${label(node)} asserts on "${name}", which is not an input of this node: unless the hosts set it, the assert fails on every host${hintFor(model, node, level, name)}`
            : optional
              ? `${label(node)} reads "${name}" only with a fallback (default or is defined): fine when nothing sets it; an input, or flow.external_vars, shows where it comes from`
              : `${label(node)} reads "${name}", which is not an input of this node${hintFor(model, node, level, name)}`,
        path: where,
        node: node.id,
        subject: name,
      });
    }
  const keywords = impl.keywords && typeof impl.keywords === 'object' ? impl.keywords : undefined;
  if (keywords && Object.keys(keywords).length > 0 && impl.kind === 'playbook')
    add({
      code: 'keyword-ignored',
      severity: 'warning',
      message: `${label(node)} runs a playbook: task keywords cannot apply to import_playbook, so they are ignored`,
      path: [...path, 'impl', 'keywords'],
      node: node.id,
    });
  else if (keywords?.vars !== undefined && impl.kind === 'role')
    add({
      code: 'keyword-ignored',
      severity: 'warning',
      message: `${label(node)} runs a role: role variables belong in params, so keywords.vars is ignored`,
      path: [...path, 'impl', 'keywords', 'vars'],
      node: node.id,
    });
}

/** Decision conditions and `until` read node inputs too (AFD-21); `until` also the step's result. */
function checkConditions(
  model: FlowModel,
  node: FlowNode,
  level: string,
  path: Path,
  flowInputs: Set<string>,
  external: Set<string>,
  add: (f: Finding) => void,
): void {
  const inputs = new Set(Object.keys(node.inputs ?? {}));
  const check = (expr: string, where: Path, what: string, result?: string) => {
    for (const name of exprRefs(expr)) {
      if (inputs.has(name) || name === result || MAGIC_VARS.test(name) || external.has(name))
        continue;
      const flow = flowInputs.has(name);
      add({
        code: 'condition-unknown-var',
        severity: flow ? 'info' : 'warning',
        message: flow
          ? `${label(node)} ${what} reads flow input "${name}" directly: add it as a node input (from: flow.${name}) to show the dependency`
          : `${label(node)} ${what} reads "${name}", which is not ${result ? `its result (${result}) or ` : ''}an input of this node${hintFor(model, node, level, name)}`,
        path: where,
        node: node.id,
        subject: name,
      });
    }
  };
  // AFD-439: a summary is rendered where the run asks a person or ends: nowhere else is it shown.
  if (
    typeof node.summary === 'string' &&
    node.summary.trim() &&
    !(node.type === 'approval' || (node.type === 'end' && level === ROOT))
  )
    add({
      code: 'summary-not-shown',
      severity: 'warning',
      message:
        node.type === 'end'
          ? `${label(node)} has a summary, and it is an exit of a subflow: the run does not end there, so nothing renders or shows it`
          : `${label(node)} has a summary, and only an approval or an end of the flow shows one`,
      path: [...path, 'summary'],
      node: node.id,
    });
  // AFD-459: hosts end at the flow's ends, and only a step checks a host.
  if (typeof node.result === 'string' && !(node.type === 'end' && level === ROOT))
    add({
      code: 'result-not-shown',
      severity: 'warning',
      message: `${label(node)} has a result label, and only an end of the flow (not a subflow's exit) has one`,
      path: [...path, 'result'],
      node: node.id,
    });
  if (node.stops_run === true && !(node.type === 'end' && node.outcome === 'failed'))
    add({
      code: 'stops-not-failed-end',
      severity: 'warning',
      message: `${label(node)} is marked to stop the run, and only an end with outcome failed does`,
      path: [...path, 'stops_run'],
      node: node.id,
    });
  if (node.verifies_recovery === true && node.type !== 'task' && node.type !== 'subflow')
    add({
      code: 'verifies-not-step',
      severity: 'warning',
      message: `${label(node)}: only a task or a subflow verifies a recovery`,
      path: [...path, 'verifies_recovery'],
      node: node.id,
    });
  if (node.verifies_change === true && node.type !== 'task' && node.type !== 'subflow')
    add({
      code: 'verifies-not-step',
      severity: 'warning',
      message: `${label(node)}: only a task or a subflow verifies a change`,
      path: [...path, 'verifies_change'],
      node: node.id,
    });
  if (node.type === 'decision' && typeof node.condition === 'string') {
    check(node.condition, [...path, 'condition'], 'condition');
    // AFD-146: the generator puts the condition inside a Jinja expression of its own.
    if (conditionHasBraces(node.condition))
      add({
        code: 'condition-braces',
        severity: 'error',
        message: `${label(node)} condition has {{ }} or {% %} inside it: write it as a when: is written, without them (x == 1, not {{ x }} == 1)`,
        path: [...path, 'condition'],
        node: node.id,
      });
  }
  const until = node.settings?.until;
  if (typeof until !== 'string' || !until.trim()) return;
  if (node.impl?.kind === 'role' || node.impl?.kind === 'playbook')
    add({
      code: 'until-not-module',
      severity: 'warning',
      message: `${label(node)} runs a ${node.impl.kind}: until applies to a module step only, so it is ignored`,
      path: [...path, 'settings', 'until'],
      node: node.id,
    });
  else {
    const result = registerName(node);
    check(until, [...path, 'settings', 'until'], 'until', result);
    // AFD-103 (round 3: R2): the whole result is a dict, so comparing it with a value never holds.
    if (comparesWholeResult(until, result))
      add({
        code: 'until-whole-result',
        severity: 'warning',
        message: `${label(node)} until compares the whole result ${result} with a value, so it never holds: test a field of it, like ${result}.stdout or ${result}.rc`,
        path: [...path, 'settings', 'until'],
        node: node.id,
      });
    // AFD-560: `failed_when: false` also covers the last try, where Until still does not hold.
    if (/^\s*(false|no|off)\s*$/i.test(String(node.impl?.keywords?.failed_when)))
      add({
        code: 'until-never-fails',
        severity: 'warning',
        message: `${label(node)} polls with until and has failed_when: false, so it leaves by ok_hosts also when until never holds. Take failed_when off (a try that fails counts as "not yet" anyway), or test the result in a decision after it`,
        path: [...path, 'impl', 'keywords', 'failed_when'],
        node: node.id,
      });
  }
}

/**
 * A summary or an approval's message that reads a name which is no input of the node: the run
 * renders it in a part of its own, where an earlier step's fact is gone, and leaves out one it
 * cannot render. `afd_each` has the node's inputs and nothing else.
 */
function checkTemplates(
  model: FlowModel,
  node: FlowNode,
  level: string,
  path: Path,
  flowInputs: Set<string>,
  external: Set<string>,
  add: (f: Finding) => void,
): void {
  const texts: [string, unknown, Path][] = [];
  if (node.type === 'approval' || (node.type === 'end' && level === ROOT))
    texts.push(['summary', node.summary, [...path, 'summary']]);
  if (node.type === 'approval')
    texts.push(['message', node.approval?.message, [...path, 'approval', 'message']]);
  const inputs = node.inputs ?? {};
  for (const [what, text, where] of texts) {
    if (typeof text !== 'string' || !text.trim()) continue;
    const each = new Set(eachHostReads(text));
    for (const name of new Set([...parseRefs(text), ...each])) {
      if (name in inputs) continue;
      const ofEach = each.has(name);
      if (!ofEach && (MAGIC_VARS.test(name) || external.has(name))) continue;
      const flow = !ofEach && flowInputs.has(name);
      const optional = !flow && !ofEach && onlyGuarded(JSON.stringify(text), name);
      add({
        code: 'template-unknown-var',
        severity: flow || optional ? 'info' : 'warning',
        brief: ofEach
          ? `The ${what} uses ${name} of each host, which is not an input, so it cannot be rendered.`
          : `${what}: ${unknownBrief(model, node, name, flow, optional)}`,
        message: flow
          ? `${label(node)} ${what} reads flow input "${name}" directly: add it as a node input (from: flow.${name}) to show the dependency`
          : optional
            ? `${label(node)} ${what} reads "${name}" only with a fallback (default or is defined): fine when nothing sets it`
            : `${label(node)} ${what} reads "${name}"${ofEach ? ' of each host (afd_each)' : ''}, which is not an input of this node, so the run may leave the ${what} out${hintFor(model, node, level, name)}`,
        path: where,
        node: node.id,
        subject: name,
      });
    }
  }
}

/** The Timing settings a step may take at run time (AFD-112, round 4: Q4). */
const RUN_TIME_TIMING = ['retries', 'delay', 'timeout'] as const;

/**
 * AFD-112 (round 4: Q4): Retries, Delay and Timeout given at run time read the step's inputs, as
 * Until does: a name that is no input is not there when Ansible renders the template, and an
 * input that holds no number fails the task.
 */
function checkTimingInputs(
  model: FlowModel,
  node: FlowNode,
  level: string,
  path: Path,
  flowInputs: Set<string>,
  external: Set<string>,
  add: (f: Finding) => void,
): void {
  if (node.type === 'approval') {
    const timeout = node.settings?.timeout;
    if (templated(timeout))
      add({
        code: 'timeout-unreadable',
        severity: 'warning',
        message: `${label(node)} timeout "${timeout}" is given at run time, but an AWX approval needs a fixed duration (30m, 4h), so it gets none`,
        path: [...path, 'settings', 'timeout'],
        node: node.id,
      });
    return;
  }
  const inputs = node.inputs ?? {};
  for (const key of RUN_TIME_TIMING) {
    const value = node.settings?.[key];
    if (!templated(value)) continue;
    const where = [...path, 'settings', key];
    for (const name of exprRefs(value)) {
      if (name in inputs || MAGIC_VARS.test(name) || external.has(name)) continue;
      const flow = flowInputs.has(name);
      add({
        code: 'setting-unknown-var',
        severity: flow ? 'info' : 'warning',
        brief: `${key}: ${unknownBrief(model, node, name, flow, false)}`,
        message: flow
          ? `${label(node)} ${key} reads flow input "${name}" directly: add it as a node input (from: flow.${name}) to show the dependency`
          : `${label(node)} ${key} reads "${name}", which is not an input of this node${hintFor(model, node, level, name)}`,
        path: where,
        node: node.id,
        subject: name,
      });
    }
    const one = singleRef(value);
    const type = one ? inputs[one]?.type : undefined;
    if (type && ['boolean', 'list', 'dict', 'host_list'].includes(type))
      add({
        code: 'setting-input-type',
        severity: 'warning',
        message: `${label(node)} ${key} reads ${one}, a ${type.replace('_', ' ')}: Ansible needs a whole number${key === 'retries' ? '' : ' of seconds'} there, so the task fails`,
        path: where,
        node: node.id,
        subject: one,
      });
  }
}

/**
 * AFD-106 (round 3: R7): a step input that nothing feeds. The participant typed a step's register
 * name into a later step; that step got an input with no `from`, and the flow validated clean while
 * the value never passed the designer's way. A default feeds it; a host list is the targets'; a
 * subflow's input feeds its inner steps.
 */
function checkUnfed(
  model: FlowModel,
  node: FlowNode,
  level: string,
  path: Path,
  name: string,
  flowInputs: Set<string>,
  external: Set<string>,
  add: (f: Finding) => void,
): void {
  const field = node.inputs?.[name];
  if (node.type === 'subflow') {
    // AFD-430: a subflow's input feeds its inner steps, and one without a source is read from the
    // hosts' own variables, which is how a role's variables are set: no problem. One marked
    // required says a value must be given, and nothing gives it (Expand Role made such inputs of
    // secret-looking variables; the steps inside then failed on an undefined name).
    if (!field?.required || isFed(field)) return;
    if (external.has(name)) return;
    const flow = flowInputs.has(name);
    add({
      code: 'input-unfed',
      severity: 'warning',
      brief: `Required input ${name} gets no value. ${flow ? `Set its source to flow.${name}.` : 'Pick its source with @, give it a default, or clear Required if the inventory sets it.'}`,
      message: `${label(node)} inputs.${name}: required, and nothing gives it a value (no from, no default)${flow ? `: flow input "${name}" has the same name: set from: flow.${name}` : ": its steps read it from the hosts' own variables, and fail when no host sets it"}`,
      path: [...path, 'inputs', name],
      node: node.id,
      subject: name,
    });
    return;
  }
  if (node.type !== 'task' && node.type !== 'approval') return;
  if (!field || !lacksSource(name, field, external)) return;
  const flow = flowInputs.has(name);
  const registers = upstreamNodes(model, node.id).find(
    (up) => registersResult(up.impl) && registerName(up) === name,
  );
  const hint = flow
    ? `: flow input "${name}" has the same name: set from: flow.${name}`
    : registers
      ? `: ${label(registers)} registers ${name}: make it an output there (Expose as node output) and pick it with @`
      : hintFor(model, node, level, name);
  add({
    code: 'input-unfed',
    severity: flow ? 'info' : 'warning',
    brief: `Input ${name} gets no value. ${flow ? `Set its source to flow.${name}.` : registers ? `Make ${name} an output of "${registers.title ?? registers.key}" and pick it with @.` : 'Pick its source with @, or give it a default.'}`,
    message: `${label(node)} inputs.${name}: nothing gives it a value (no from, no default)${hint}`,
    path: [...path, 'inputs', name],
    node: node.id,
    subject: name,
  });
}

/** A subflow output without from lifts the inner output of the same name (AFD-21). */
function checkLifts(node: FlowNode, path: Path, add: (f: Finding) => void): void {
  if (node.type !== 'subflow' || !node.subflow?.nodes?.length) return;
  for (const [name, field] of Object.entries(node.outputs ?? {})) {
    if (field?.from) continue;
    const lift = liftOf(node, name);
    if (lift && 'inner' in lift) continue;
    add({
      code: 'subflow-output-unset',
      severity: 'warning',
      message: lift
        ? `Subflow ${label(node)} output ${name}: ${lift.ambiguous.join(' and ')} all have it; name one in from (${lift.ambiguous[0]}.${name})`
        : `Subflow ${label(node)} output ${name}: no inner step has an output ${name}, so nothing sets it; name the inner output it lifts in from (<step>.<output>)`,
      path: [...path, 'outputs', name],
      node: node.id,
    });
  }
}

function checkReferences(model: FlowModel, add: (f: Finding) => void): void {
  const flowInputs = new Set(Object.keys(model.doc.flow?.inputs ?? {}));
  const external = externalVars(model);
  for (const { node, path, level } of model.nodes.values()) {
    for (const side of ['inputs', 'outputs'] as const) {
      for (const [name, field] of Object.entries(node[side] ?? {})) {
        const from = field?.from;
        if (typeof from !== 'string' || !from) {
          if (side === 'inputs')
            checkUnfed(model, node, level, path, name, flowInputs, external, add);
          continue;
        }
        const src = resolveFrom(model, node, level, side, from);
        // AFD-242: a disabled step makes nothing; what reads it has no value at run time.
        const off = src.kind === 'output' ? disabledBy(model, src.node.id) : undefined;
        if (off && !disabledBy(model, node.id))
          add({
            code: 'reads-disabled',
            severity: 'warning',
            message: `${label(node)} ${side}.${name} reads "${from}", but ${label(off)} is disabled and makes nothing: give it a default, or enable ${label(off)}`,
            path: [...path, side, name, 'from'],
            node: node.id,
            subject: name,
          });
        if (src.kind === 'output' && side === 'inputs') {
          const at: Path = [...path, side, name, 'from'];
          checkCollision(model, node, src.node, src.name, from, at, name, add);
          checkShadowed(model, node, src.node, from, at, name, add);
          if (field.default === undefined && !field.optional && !guarded(node, name))
            checkProducerRuns(model, node, src.node, src.name, from, at, name, add);
        }
        if (src.kind !== 'unresolved') continue;
        add({
          code: 'from-unresolved',
          severity: 'warning',
          message: `${label(node)} ${side}.${name}: "${from}" ${src.why}`,
          path: [...path, side, name, 'from'],
          node: node.id,
          subject: name,
        });
      }
    }
    checkLifts(node, path, add);
  }
  checkTopLevelOutcomes(model, add);
  checkContractFields('The flow', model.doc.flow, ['flow'], undefined, add);
  for (const { node, path, level } of model.nodes.values()) {
    checkBindingVars(model, node, level, path, flowInputs, external, add);
    checkConditions(model, node, level, path, flowInputs, external, add);
    checkTemplates(model, node, level, path, flowInputs, external, add);
    checkTimingInputs(model, node, level, path, flowInputs, external, add);
    checkSettings(node, path, add);
    checkBindingFields(node, path, add);
    checkContractFields(label(node), node, path, node.id, add);
    checkPlaybookDir(node, path, add);
    checkScript(model, node, path, add);
    const wrong = nodeModuleProblem(model, node.id);
    if (wrong)
      add({
        code: wrong.code,
        severity: wrong.severity,
        message: `${label(node)}: ${wrong.problem}`,
        path: [...path, 'impl', 'ref'],
        node: node.id,
        fix: wrong.fix,
      });
    checkNotify(model, node, level, path, add);
    // AFD-273: who decides is a question only an approval asks.
    if (node.approval && node.type !== 'approval')
      add({
        code: 'approval-fields',
        severity: 'warning',
        message: `"${node.title}" is not an approval: its approvers, notify and message mean nothing`,
        path: [...path, 'approval'],
        node: node.id,
      });
  }
  const runtime = model.doc.flow?.runtime?.kind;
  const v2 = formatOf(model.doc) >= 2;
  // AWX workflows split at top-level approvals (AFD-11, ADR-0016).
  const plan = planSegments(model);
  for (const p of plan?.problems ?? [])
    add({
      code: 'awx-segments',
      severity: runtime === 'awx_workflow' ? 'error' : 'warning',
      message: `${p.message}. Local and skeleton runs approve automatically`,
      path: p.node ? (model.nodes.get(p.node)?.path ?? []) : ['nodes'],
      node: p.node,
    });
  for (const { node, gate, by } of oncePerPart(model, plan))
    if (!disabledBy(model, node.id) && !disabledBy(model, gate.id))
      add({
        code: 'once-per-part',
        severity: 'warning',
        message: `${label(node)} can run twice: ${by} does its work once for the hosts that arrive together, and some hosts come to it before ${label(gate)} is decided and some after. Give each side a step of its own, or accept this with a reason when a second run does no harm`,
        path: model.nodes.get(node.id)?.path ?? [],
        node: node.id,
      });
  if (v2 && runtime)
    add({
      code: 'runtime-kind',
      severity: 'info',
      message: `In format 2 the flow's runtime is worked out from the flow (it is ${runtimeKind(model)}): runtime.kind can go`,
      path: ['flow', 'runtime', 'kind'],
    });
  else if (runtime && runtime !== 'ansible_playbook') {
    const split = !!plan && plan.problems.length === 0 && plan.segments.length > 0;
    const inferred = split ? 'awx_workflow' : 'awx_job';
    if (runtime !== inferred) {
      add({
        code: 'runtime-kind',
        severity: 'info',
        message: `runtime.kind is ${runtime}, but the compiled engine produces ${inferred} for this flow`,
        path: ['flow', 'runtime', 'kind'],
      });
    }
  }
  for (const level of model.levels.values()) {
    if (level.id === ROOT) continue;
    const parent = model.nodes.get(level.parent ?? '')?.node;
    if (parent) checkBoundaryFlow(model, parent, level.nodes, level.edges, add);
    const boundary = parent?.subflow?.boundary;
    if (!parent || !boundary) continue;
    const base = model.nodes.get(parent.id)?.path ?? [];
    const inner = new Set(level.nodes.map((n) => n?.id));
    if (boundary.in && !inner.has(boundary.in)) {
      add({
        code: 'boundary-ref',
        severity: 'warning',
        message: `Subflow ${label(parent)}: boundary.in is not an inner node`,
        path: [...base, 'subflow', 'boundary', 'in'],
        node: parent.id,
      });
    }
    const parentPorts = new Set(portsFor(parent).map((p) => p.name));
    for (const [port, refs] of Object.entries(boundary.outputs ?? {})) {
      if (!parentPorts.has(port)) {
        add({
          code: 'boundary-ref',
          severity: 'warning',
          message: `Subflow ${label(parent)}: boundary output "${port}" is not a port of the subflow node`,
          path: [...base, 'subflow', 'boundary', 'outputs', port],
          node: parent.id,
        });
      }
      for (const ref of refs ?? []) {
        const from = level.nodes.find((n) => n?.id === ref?.node);
        if (!from) {
          add({
            code: 'boundary-ref',
            severity: 'warning',
            message: `Subflow ${label(parent)}: boundary output "${port}" refers to a node outside the subflow`,
            path: [...base, 'subflow', 'boundary', 'outputs', port],
            node: parent.id,
          });
        } else if (!isPortLegal(from, ref.port) || portDirection(ref.port) !== 'out') {
          add({
            code: 'boundary-ref',
            severity: 'warning',
            message: `Subflow ${label(parent)}: ${label(from)} has no output "${ref.port}" to leave through "${port}"`,
            path: [...base, 'subflow', 'boundary', 'outputs', port],
            node: parent.id,
          });
        } else if (
          level.edges.some((e) => e?.from?.node === ref.node && e.from.port === ref.port)
        ) {
          add({
            code: 'boundary-ref',
            severity: 'warning',
            message: `Subflow ${label(parent)}: ${label(from)} · ${ref.port} is wired inside and also leaves through "${port}"`,
            path: [...base, 'subflow', 'boundary', 'outputs', port],
            node: parent.id,
          });
        }
      }
    }
  }
}

/**
 * 03 "Subflow boundary": hosts must be able to enter the inner graph, every enabled output of the
 * subflow must be fed from inside (an exit, or a fail port that bubbles up), and an inner outcome
 * that neither continues inside nor leaves the subflow strands its hosts (D-23).
 */
function checkBoundaryFlow(
  model: FlowModel,
  parent: FlowNode,
  nodes: FlowNode[],
  edges: { from: PortRef; to: PortRef }[],
  add: (f: Finding) => void,
): void {
  const inner = nodes.filter((n): n is FlowNode => !!n?.id);
  if (inner.length === 0) return;
  const base = model.nodes.get(parent.id)?.path ?? [];
  const boundary = parent.subflow?.boundary;
  if (!boundary?.in) {
    add({
      code: 'boundary-no-entry',
      severity: 'warning',
      message: `Subflow ${label(parent)} has no entry step: hosts reaching it never run its inner steps`,
      path: [...base, 'subflow'],
      node: parent.id,
    });
  }
  const taken = levelTaken(edges, parent);
  for (const port of portsFor(parent)) {
    if (port.direction !== 'out' || port.name === 'cancelled') continue;
    const fed =
      (boundary?.outputs?.[port.name] ?? []).length > 0 ||
      fedByBubbling(parent, port.name, inner, taken);
    if (!fed) {
      add({
        code: 'boundary-port-unfed',
        severity: 'warning',
        message: `Subflow ${label(parent)} · ${port.name} is never taken: no inner step leaves through it`,
        path: [...base, 'subflow'],
        node: parent.id,
        port: port.name,
      });
    }
  }
  for (const n of inner) {
    for (const p of portsFor(n)) {
      if (p.direction !== 'out' || p.fail || p.name === 'cancelled') continue;
      if (!untaken(n.id, p.name, taken)) continue;
      add({
        code: 'inner-exit-unmapped',
        severity: 'warning',
        message: `${label(n)} · ${p.name} inside ${label(parent)} leads nowhere: its hosts never reach an outer port`,
        path: model.nodes.get(n.id)?.path ?? [],
        node: n.id,
        port: p.name,
      });
    }
  }
}

/**
 * An outcome on the top level that leads nowhere strands its hosts, as an unmapped inner exit
 * does inside a subflow (AFD-31: warned at every level).
 */
function checkTopLevelOutcomes(model: FlowModel, add: (f: Finding) => void): void {
  const level = model.levels.get(ROOT);
  if (!level) return;
  const wired = new Set(level.edges.map((e) => `${e?.from?.node}|${e?.from?.port}`));
  for (const n of level.nodes) {
    if (!n?.id) continue;
    for (const p of portsFor(n)) {
      if (p.direction !== 'out' || p.fail || p.name === 'cancelled') continue;
      if (wired.has(`${n.id}|${p.name}`)) continue;
      add({
        code: 'success-port-unwired',
        severity: 'warning',
        message: `${label(n)} · ${p.name} leads nowhere: its hosts stop there without reaching an end node`,
        path: model.nodes.get(n.id)?.path ?? [],
        node: n.id,
        port: p.name,
      });
    }
  }
}

/**
 * Every use of an input in the binding goes through `| default(…)`, as the handlers an import
 * writes do (`(x_result | default({})) is changed`): a missing value is expected there.
 */
/**
 * Every read of `name` in the text goes through `| default` or tests whether it is defined, so a
 * missing value is handled where it is read (AFD-185, AFD-187).
 */
function onlyGuarded(text: string, name: string): boolean {
  const uses = text.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0;
  const safe =
    (text.match(new RegExp(`\\b${name}\\s*\\|\\s*default\\b`, 'g'))?.length ?? 0) +
    (text.match(new RegExp(`\\b${name}\\s+is\\s+(not\\s+)?(defined|undefined|none)\\b`, 'g'))
      ?.length ?? 0);
  return uses > 0 && uses <= safe;
}

function guarded(node: FlowNode, input: string): boolean {
  // A when (or a list item of it) that tests the input guards the whole step.
  const when = node.impl?.keywords?.when;
  const tests = new RegExp(`\\b${input}\\s+is\\s+defined\\b`);
  if ((Array.isArray(when) ? when : [when]).some((w) => typeof w === 'string' && tests.test(w)))
    return true;
  const text = JSON.stringify([
    node.impl?.params ?? {},
    node.impl?.keywords ?? {},
    node.condition ?? '',
    node.settings?.until ?? '',
  ]);
  const uses = text.match(new RegExp(`\\b${input}\\b`, 'g'))?.length ?? 0;
  const safe =
    (text.match(new RegExp(`\\b${input}\\s*\\|\\s*default\\b`, 'g'))?.length ?? 0) +
    (text.match(new RegExp(`\\b${input}\\s+is\\s+(not\\s+)?(defined|undefined|none)\\b`, 'g'))
      ?.length ?? 0);
  return uses > 0 && uses <= safe;
}

/** The step that really sets a node's output: a subflow output follows its lift inward. */
function producerOf(node: FlowNode, output: string, depth = 0): FlowNode {
  if (node.type !== 'subflow' || depth > 16) return node;
  const lift = liftOf(node, output);
  return lift && 'inner' in lift ? producerOf(lift.inner, lift.output, depth + 1) : node;
}

/**
 * The host variables steps write, by step: every module step's register, and the variables
 * outputs land in (a register, or the step's own captured variable, AFD-53).
 */
function hostVariables(model: FlowModel): Map<string, Set<Ulid>> {
  const vars = new Map<string, Set<Ulid>>();
  const add = (root: string, id: Ulid) => vars.set(root, (vars.get(root) ?? new Set()).add(id));
  for (const { node } of model.nodes.values()) {
    if (node.type === 'subflow') continue;
    if (registersResult(node.impl)) add(registerName(node), node.id);
    for (const out of Object.keys(node.outputs ?? {}))
      add(outputVar(model, node, out).split('.')[0] ?? out, node.id);
  }
  return vars;
}

const variablesOf = new WeakMap<FlowModel, Map<string, Set<Ulid>>>();

/**
 * `from: a.result` reads a host variable (AFD-31). Outputs other than registers are captured into
 * the step's own variable (AFD-53); a register is named by the flow, so another step registering the
 * same name between the producer and the reader, or a flow input (an extra var) of that name,
 * changes what the reader gets: an error.
 */
function checkCollision(
  model: FlowModel,
  reader: FlowNode,
  target: FlowNode,
  output: string,
  from: string,
  path: Path,
  input: string,
  add: (f: Finding) => void,
): void {
  const producer = producerOf(target, output);
  const root = outputVar(model, target, output).split('.')[0] ?? output;
  let vars = variablesOf.get(model);
  if (!vars) {
    vars = hostVariables(model);
    variablesOf.set(model, vars);
  }
  const flowInput = root in (model.doc.flow?.inputs ?? {});
  // AFD-336: steps that register the same name before the producer, after the reader or on
  // another branch are how playbooks reuse a register; only one that can run between the two
  // changes what the reader gets. Where the input has the register's own name, input-shadowed
  // already says so.
  const between = settersBetween(model, reader, producer, vars.get(root) ?? new Set());
  const others = (input === root && !flowInput ? [] : between).map(label);
  if (others.length === 0 && !flowInput) return;
  const who = [...(flowInput ? [`the flow input ${root}`] : []), ...others].join(', ');
  add({
    code: 'register-collision',
    severity: 'error',
    brief: flowInput
      ? `Input ${input} reads the register ${root}, but the flow input ${root} always wins. Rename the register (Binding) or the flow input.`
      : `Input ${input} reads the register ${root}, which ${others.join(', ')} set${others.length > 1 ? '' : 's'} again before this step. Give one of them its own register name (Binding).`,
    message: `${label(reader)} inputs.${input}: "${from}" reads the register ${root}, which ${who} also set${others.length + (flowInput ? 1 : 0) > 1 ? '' : 's'}${flowInput ? '' : ' before this step'}: it reads ${flowInput ? 'the flow input' : 'the value set last'}`,
    path,
    node: reader.id,
  });
}

/** The nodes reachable on a level from `start` over its wires, never passing `skip`. */
function reachable(
  edges: { from: PortRef; to: PortRef }[],
  start: Ulid[],
  skip?: Ulid,
  blocked?: Set<string>,
): Set<Ulid> {
  const seen = new Set<Ulid>(start.filter((s) => s !== skip));
  const queue = [...seen];
  const open = blocked?.size
    ? edges.filter((e) => !blocked.has(`${e?.from?.node}|${e?.from?.port}`))
    : edges;
  // AFD-162: wires by node, built once per level, instead of every wire per visited node.
  for (let i = 0; i < queue.length; i++)
    for (const to of successors(open, queue[i] as Ulid)) {
      if (to === skip || seen.has(to)) continue;
      seen.add(to);
      queue.push(to);
    }
  return seen;
}

type ModelLevel = NonNullable<ReturnType<FlowModel['levels']['get']>>;

/**
 * AFD-336: the steps of `setters` that can run after the producer and before the reader: on the
 * producer's level, past its success ports and with a path on to the reader (a setter inside a
 * subflow counts as that subflow). Every other setter, the whole list, when the two are not placed
 * on one level.
 */
function settersBetween(
  model: FlowModel,
  reader: FlowNode,
  producer: FlowNode,
  setters: Set<Ulid>,
): FlowNode[] {
  const others = [...setters].filter((id) => id !== producer.id);
  const place = producerPlace(model, reader, producer);
  if (!place) return others.flatMap((id) => model.nodes.get(id)?.node ?? []);
  const { level, target } = place;
  const after = reachable(level.edges, okTargets(level, producer.id));
  const found: FlowNode[] = [];
  for (const id of others) {
    let at = model.nodes.get(id);
    while (at && at.level !== level.id) at = model.nodes.get(at.level);
    if (!at || at.node.id === producer.id || at.node.id === target) continue;
    if (after.has(at.node.id) && reachable(level.edges, okTargets(level, at.node.id)).has(target))
      found.push(model.nodes.get(id)?.node ?? at.node);
  }
  return found;
}

/** Where a `from:` is checked: the producer's level, the reader (or the subflow around it) on it. */
function producerPlace(
  model: FlowModel,
  reader: FlowNode,
  producer: FlowNode,
): { level: ModelLevel; target: Ulid; entries: Ulid[] } | undefined {
  const where = model.nodes.get(producer.id)?.level;
  const level = where ? model.levels.get(where) : undefined;
  if (!level) return undefined;
  let at = model.nodes.get(reader.id);
  while (at && at.level !== where) at = model.nodes.get(at.level);
  if (!at || at.node.id === producer.id) return undefined;
  const parent = level.parent ? model.nodes.get(level.parent)?.node : undefined;
  const entries =
    level.id === ROOT
      ? level.nodes.filter((n) => n?.type === 'start').map((n) => n.id)
      : parent?.subflow?.boundary?.in
        ? [parent.subflow.boundary.in]
        : [];
  return { level, target: at.node.id, entries };
}

/**
 * AFD-212: whether a step sets a host variable of this name: its register, a set_fact of it, or an
 * output of that name (a step's output is a fact of its own name, AFD-53). Generated plays pass an
 * input as a play var, and Ansible ranks set_fact and register above play vars: once a step has
 * set the input's name, the reader gets that fact, whatever its `from:` names.
 */
function setsName(node: FlowNode, name: string): boolean {
  if (node.type === 'subflow') return false;
  const impl = node.impl;
  if (impl?.kind === 'module' && (registerName(node) === name || setFactNames(impl).includes(name)))
    return true;
  if (impl?.kind === 'script' && registerName(node) === name) return true;
  return !!node.outputs && name in node.outputs && !fromRegister(node, name);
}

/** The steps that set a name, and those with every subflow around them (which may set it). */
interface NameSetters {
  sets: Set<Ulid>;
  may: Set<Ulid>;
}

const settersByModel = new WeakMap<FlowModel, Map<string, NameSetters>>();

function nameSetters(model: FlowModel, name: string): NameSetters {
  let byName = settersByModel.get(model);
  if (!byName) {
    byName = new Map();
    settersByModel.set(model, byName);
  }
  let found = byName.get(name);
  if (!found) {
    found = { sets: new Set(), may: new Set() };
    for (const { node } of model.nodes.values()) {
      if (!setsName(node, name)) continue;
      found.sets.add(node.id);
      for (let at = model.nodes.get(node.id); at; at = model.nodes.get(at.level))
        found.may.add(at.node.id);
    }
    byName.set(name, found);
  }
  return found;
}

/** Where a node's wires lead from its success ports (not its fail ports). */
function okTargets(level: ModelLevel, node: Ulid): Ulid[] {
  return level.edges
    .filter((e) => e?.from?.node === node && !isFailPort(e.from.port))
    .map((e) => e.to.node);
}

/**
 * The step a `from:` reads must have run, and succeeded, for every host that gets here (AFD-31):
 * on its level it lies on every path from the entry to the reader (or the subflow holding it), and
 * no path from its fail ports leads there. AFD-212: a step on that level that sets the input's own
 * name does as well, since the reader gets that fact (see setsName).
 */
function checkProducerRuns(
  model: FlowModel,
  reader: FlowNode,
  producer: FlowNode,
  output: string | undefined,
  from: string,
  path: Path,
  input: string,
  add: (f: Finding) => void,
): void {
  const place = producerPlace(model, reader, producer);
  if (!place) return;
  const { level, target, entries } = place;
  const setters = nameSetters(model, input);
  const others = level.nodes.filter(
    (n): n is FlowNode =>
      !!n &&
      n.id !== producer.id &&
      n.id !== target &&
      (setters.sets.has(n.id) || (n.type === 'subflow' && input in (n.outputs ?? {}))),
  );
  const covers = new Set([producer.id, ...others.map((n) => n.id)]);
  const by = others.length
    ? `${label(producer)} or ${others.map(label).join(', ')} (which set ${input} too)`
    : label(producer);
  const say = (why: string) =>
    add({
      code: 'ref-may-be-undefined',
      severity: 'warning',
      brief: `Input ${input} may be missing for some hosts: it ${why}. Read it where every path has run it, or give the input a default.`,
      message: `${label(reader)} inputs.${input}: "${from}" ${why}: those hosts arrive without the value`,
      path,
      node: reader.id,
      subject: input,
    });
  // AFD-187: a decision that tests the value is defined keeps hosts without it off its true side.
  const guards = definedGuards(level.nodes, [input, ...(output ? [output] : [])]);
  // Past a step that sets the value, a host has it; one that fails in it has what it had before.
  const notRun = new Set(guards);
  const notSet = new Set(guards);
  for (const e of level.edges) {
    if (!e?.from || !covers.has(e.from.node)) continue;
    const key = `${e.from.node}|${e.from.port}`;
    notRun.add(key);
    if (!isFailPort(e.from.port)) notSet.add(key);
  }
  if (entries.length > 0 && reachable(level.edges, entries, undefined, notRun).has(target)) {
    say(`is set by ${by}, which some paths to here do not run`);
    return;
  }
  const failed = level.edges
    .filter((e) => e?.from && covers.has(e.from.node) && isFailPort(e.from.port))
    .map((e) => e.to.node);
  const starts = entries.length > 0 ? entries : failed;
  if (failed.length > 0 && reachable(level.edges, starts, undefined, notSet).has(target))
    say(`is set by ${by}, and hosts that fail in it still get here`);
}

/**
 * AFD-212: another step sets the input's own name where it wins over the `from:` (see setsName):
 * after the `from:` step when that step sets the name too, else anywhere before the reader.
 */
function checkShadowed(
  model: FlowModel,
  reader: FlowNode,
  producer: FlowNode,
  from: string,
  path: Path,
  input: string,
  add: (f: Finding) => void,
): void {
  const setters = nameSetters(model, input);
  if (setters.may.size === 0) return;
  const place = producerPlace(model, reader, producer);
  if (!place) return;
  const { level, target, entries } = place;
  const producerSets = setters.may.has(producer.id);
  const before = producerSets
    ? reachable(level.edges, okTargets(level, producer.id))
    : reachable(level.edges, entries);
  const later = level.nodes.filter(
    (n): n is FlowNode =>
      !!n &&
      n.id !== producer.id &&
      n.id !== target &&
      setters.may.has(n.id) &&
      before.has(n.id) &&
      reachable(level.edges, okTargets(level, n.id)).has(target),
  );
  if (later.length === 0) return;
  const names = later.map(label).join(', ');
  add({
    code: 'input-shadowed',
    severity: 'warning',
    brief: `Input ${input} gets the value ${names} set${later.length > 1 ? '' : 's'}, not "${from}". Rename the input, or read it from the step that sets it last.`,
    message: `${label(reader)} inputs.${input}: "${from}" is not what the step reads after ${names}: ${later.length > 1 ? 'they set' : 'it sets'} ${input} too, and a set_fact or register wins over the input, so the step reads the value set last`,
    path,
    node: reader.id,
    subject: input,
  });
}

/**
 * AFD-454: a step a Rollback reverses that does not say how. The pattern builds "Undo <step>" from
 * each step's `undo`; without one it leaves a step to build, and nothing said which.
 */
function checkUndoMissing(model: FlowModel, add: (f: Finding) => void): void {
  const told = new Set<Ulid>();
  for (const { edge } of model.edges.values()) {
    const target = model.nodes.get(edge?.to?.node);
    if (!target || !isRollback(target.node) || !isFailPort(edge?.from?.port ?? '')) continue;
    const source = model.nodes.get(edge.from.node);
    const level = source && model.levels.get(source.level);
    if (!source || !level) continue;
    for (const n of undone(level, source.node)) {
      const own = n.settings?.inventory_target?.trim();
      // AFD-591: a Rollback made before its undo steps kept the target reverses it elsewhere.
      for (const u of own && n.undo?.ref ? (target.node.subflow?.nodes ?? []) : [])
        if (
          u?.title === `Undo ${n.title}` &&
          u.impl?.ref === n.undo?.ref &&
          !u.settings?.inventory_target?.trim() &&
          !target.node.settings?.inventory_target?.trim() &&
          !told.has(u.id)
        ) {
          told.add(u.id);
          add({
            code: 'undo-elsewhere',
            severity: 'warning',
            message: `${label(u)} reverses ${label(n)}, which runs on ${own}, but runs on the hosts that failed: give it the same inventory target`,
            path: model.nodes.get(u.id)?.path ?? ['nodes'],
            node: u.id,
          });
        }
      // A step with nothing bound is a TODO already; a subflow's own steps say theirs.
      if (told.has(n.id) || n.undo?.ref || n.type !== 'task' || !n.impl?.ref || n.disabled)
        continue;
      told.add(n.id);
      add({
        code: 'undo-missing',
        severity: 'info',
        message: `${label(n)} is reversed by ${label(target.node)} but does not say what undoes it: set it in Behavior › Undo, or leave it if the step changes nothing`,
        path: model.nodes.get(n.id)?.path ?? ['nodes'],
        node: n.id,
      });
    }
  }
}

/** D-09: you cannot roll back a device you cannot reach. */
/**
 * AFD-459: a flow that rolls back and never checks the host afterwards: said once, on its first
 * rollback step, as a note. A run of it reads "recovery not verified" for every such host.
 */
function checkRecoveryVerified(model: FlowModel, add: (f: Finding) => void): void {
  const rollbacks: { node: FlowNode; path: Finding['path'] }[] = [];
  const checks: FlowNode[] = [];
  for (const { node, path } of model.nodes.values()) {
    if (disabledBy(model, node.id)) continue;
    if (node.verifies_recovery === true) checks.push(node);
    if (isRollback(node)) rollbacks.push({ node, path });
  }
  const [first] = rollbacks;
  // AFD-560: a check inside the rollback, or before it, runs while the rollback is not over.
  const within = (id: Ulid, outer: Ulid): boolean => {
    for (let at: Ulid | undefined = id; at && at !== ROOT; at = model.nodes.get(at)?.level)
      if (at === outer) return true;
    return false;
  };
  const after = (check: FlowNode) => {
    const before = upstreamNodes(model, check.id);
    return rollbacks.some(
      (r) => !within(check.id, r.node.id) && before.some((n) => within(r.node.id, n.id)),
    );
  };
  if (checks.some(after)) return;
  const [check] = checks;
  if (first)
    add({
      code: 'rollback-not-verified',
      severity: 'info',
      message: check
        ? `${label(first.node)} rolls hosts back, and ${label(check)}, which is to verify the recovery, does not come after it: a run says "recovery not verified". Wire a step that checks the host after the rollback, outside its subflow`
        : `${label(first.node)} rolls hosts back, and no step verifies the recovery`,
      path: first.path,
      node: first.node.id,
    });
}

function checkUnreachableRollback(model: FlowModel, add: (f: Finding) => void): void {
  for (const { edge, path } of model.edges.values()) {
    if (edge?.from?.port !== 'unreachable') continue;
    const target = model.nodes.get(edge.to?.node)?.node;
    if (!isRollback(target)) continue;
    const source = model.nodes.get(edge.from.node)?.node;
    add({
      code: 'rollback-unreachable',
      severity: 'warning',
      message: `${label(source)} · unreachable goes to ${label(target)}: unreachable hosts cannot be rolled back; notify or retry instead`,
      path,
      edge: edge.id,
    });
  }
}

/**
 * Decisions in either format (AFD-51): each names something that exists and says why. Ports also
 * get the AFD-15 checks (a fail port, one decision, not wired).
 */
function checkDecisions(model: FlowModel, add: (f: Finding) => void): void {
  const seen = new Set<string>();
  (model.doc.decisions ?? []).forEach((d, i) => {
    const a = acceptedOf(d, i);
    if (!a) return;
    const path: Path = ['decisions', i];
    const entry = a.node ? model.nodes.get(a.node) : undefined;
    const what =
      a.area === 'port'
        ? 'Open-on-purpose decision'
        : a.area === 'drift'
          ? 'Ignored drift item'
          : a.area === 'lens'
            ? `Accepted finding ${a.what}`
            : `Accepted problem ${a.what}`;
    if (a.node && !entry) {
      add({
        code: 'stale-decision',
        severity: 'warning',
        message: `${what} refers to a node that does not exist: ${a.node}`,
        path,
      });
      return;
    }
    if (a.area === 'port') {
      if (!entry || !portsFor(entry.node).some((p) => p.name === a.what)) {
        add({
          code: 'stale-decision',
          severity: 'warning',
          message: `Decision refers to a port that does not exist: ${a.node} · ${a.what}`,
          path,
        });
        return;
      }
      const id = `${a.node}|${a.what}`;
      if (seen.has(id))
        add({
          code: 'duplicate-decision',
          severity: 'warning',
          message: `${label(entry.node)} · ${a.what} has more than one decision`,
          path,
          node: a.node,
        });
      seen.add(id);
      if (!isFailPort(a.what))
        add({
          code: 'decision-not-fail',
          severity: 'info',
          message: `${label(entry.node)} · ${a.what} is not a fail port; open on purpose has no effect`,
          path,
          node: a.node,
        });
      const edges = model.levels.get(entry.level)?.edges ?? [];
      if (edges.some((e) => e?.from?.node === a.node && e.from.port === a.what))
        add({
          code: 'decision-on-connected',
          severity: 'info',
          message: `${label(entry.node)} · ${a.what} is wired; its open-on-purpose decision has no effect`,
          path,
          node: a.node,
        });
    }
    // AFD-440: only a flow that requires reasons reports a decision without one.
    if (!a.reason?.trim() && reasonsRequired(model.doc))
      add({
        code: 'decision-no-reason',
        severity: 'warning',
        message:
          a.area === 'port' && entry
            ? `Open-on-purpose decision for ${label(entry.node)} · ${a.what} has no reason`
            : `${what}${entry ? ` for ${label(entry.node)}` : ''} has no reason`,
        path,
        ...(a.node ? { node: a.node } : {}),
      });
  });
}

/**
 * AFD-187: the true ports of decisions that test one of `names` is defined (`x is defined`, not
 * negated): hosts without the value take false there, so paths through true do not count.
 */
function definedGuards(nodes: (FlowNode | undefined)[], names: string[]): Set<string> {
  const out = new Set<string>();
  for (const n of nodes) {
    if (n?.type !== 'decision' || typeof n.condition !== 'string') continue;
    for (const name of names)
      if (new RegExp(`\\b${name}\\s+is\\s+defined\\b`).test(n.condition)) out.add(`${n.id}|true`);
  }
  return out;
}

/** AFD-183: the facts a set_fact step sets, which its own parameters may read (accumulators). */
/**
 * AFD-292: notify links. A name a step notifies reaches a handler of its level (by key, or a topic it
 * listens to); a handler is notified by some step, which comes before it on the hosts' way and can
 * report a change (a step bound to a module).
 */
function checkNotify(
  model: FlowModel,
  node: FlowNode,
  levelId: string,
  path: Path,
  add: (f: Finding) => void,
): void {
  const level = model.levels.get(levelId);
  if (!level) return;
  if (node.notify?.length) {
    for (const name of unknownNotifyNames(node, level.nodes))
      add({
        code: 'notify-unknown',
        severity: 'warning',
        message: `${label(node)} notifies "${name}", which is no handler of this level: mark a step Runs When Notified, or listen to "${name}" on one`,
        path: [...path, 'notify'],
        node: node.id,
        subject: name,
      });
    if (!reportsChange(node))
      add({
        code: 'notify-no-change',
        severity: 'warning',
        message: `${label(node)} notifies handlers but cannot say it changed something: only a step bound to a module reports a change, not a role, a task file or a playbook`,
        path: [...path, 'notify'],
        node: node.id,
      });
    for (const h of handlersNotifiedBy(node, level.nodes))
      if (h.id !== node.id && !reaches(level.edges, node.id, h.id))
        add({
          code: 'handler-not-after',
          severity: 'warning',
          message: `${label(h)} is notified by ${label(node)} but is not after it on the hosts' way: it would run before the change, or not at all`,
          path: [...path, 'notify'],
          node: node.id,
          subject: h.key,
        });
  }
  if (node.notified) {
    if (node.type !== 'task')
      add({
        code: 'handler-not-task',
        severity: 'warning',
        message: `${label(node)} is not a step: only a step runs when notified`,
        path: [...path, 'notified'],
        node: node.id,
      });
    else if (!notifiersOf(node, level.nodes).length)
      add({
        code: 'handler-unnotified',
        severity: 'warning',
        message: `${label(node)} runs only when notified, and no step of this level notifies it: it never runs`,
        path: [...path, 'notified'],
        node: node.id,
      });
  }
}

/** AFD-275: a script binding the generator could not write as it is meant to run. */
function checkScript(
  model: FlowModel,
  node: FlowNode,
  path: Path,
  add: (f: Finding) => void,
): void {
  const impl = node.impl;
  if (impl?.kind !== 'script') return;
  const [problem, fix] =
    node.type !== 'task'
      ? [
          `${label(node)} is a ${node.type}: only a task runs a script`,
          'Bind the script on a task step.',
        ]
      : formatOf(model.doc) < 2
        ? [
            `${label(node)} runs a script, which needs flow format 2: run Upgrade Flow Format`,
            'Run Upgrade Flow Format (flow_edit op upgrade_format).',
          ]
        : (scriptCheck(impl.ref ?? '', impl.params) ?? []);
  if (!problem) return;
  add({
    code: 'script-binding',
    severity: 'error',
    message: problem.startsWith(label(node)) ? problem : `${label(node)}: ${problem}`,
    path: [...path, 'impl'],
    node: node.id,
    ...(fix ? { fix } : {}),
  });
}

/**
 * AFD-176: generated plays run from generated/, so a parameter that reads playbook_dir finds
 * nothing the source kept next to its playbook. afd_repo_root is the repository root.
 */
function checkPlaybookDir(node: FlowNode, path: Path, add: (f: Finding) => void): void {
  const impl = node.impl;
  if (!impl || impl.kind === 'playbook') return;
  if (!/\bplaybook_dir\b/.test(JSON.stringify([impl.params ?? null, impl.keywords ?? null])))
    return;
  add({
    code: 'binding-playbook-dir',
    severity: 'warning',
    message: `${label(node)} reads playbook_dir, which is the flow's generated/ folder when it runs: write repository paths from {{ afd_repo_root }}, the repository root the generated play sets`,
    path: [...path, 'impl'],
    node: node.id,
  });
}
