// What a flow file looks like, apart from what it says (AFD-49, AFD-50): its format version and
// the order of the keys a writer puts into a node. Shared by the commands and the upgrade steps.
import type { FlowDocument, HandlerKind } from './types';

/** The format new flows are written in, and what Upgrade Flow Format leads to. */
export const CURRENT_FORMAT = 2;

export function formatOf(doc: Pick<FlowDocument, 'schema_version'> | undefined): number {
  const v = Number(doc?.schema_version);
  return Number.isInteger(v) && v > 0 ? v : 1;
}

/**
 * AFD-494: the file's format when it is newer than this designer reads. What it says may not be
 * what is shown, and an edit could write something its own designer does not expect.
 */
export function newerFormat(doc: Pick<FlowDocument, 'schema_version'>): number | undefined {
  const version = formatOf(doc);
  return version > CURRENT_FORMAT ? version : undefined;
}

export class FormatError extends Error {
  constructor(
    readonly code: 'format-newer' | 'format-current' | 'needs-format',
    message: string,
  ) {
    super(message);
    this.name = 'FormatError';
  }
}

/**
 * For an edit that needs a newer format (a field format 1 does not have): explains the upgrade
 * instead of writing something a format 1 reader would reject.
 */
export function requireFormat(doc: FlowDocument, version: number, what: string): void {
  if (formatOf(doc) >= version) return;
  throw new FormatError(
    'needs-format',
    `${what} needs flow format ${version}; this file is format ${formatOf(doc)}. Run Upgrade Flow Format (one undo step reverts it), then try again.`,
  );
}

/** Where a writer puts each key of a node, so files read the same whoever wrote them. */
export const NODE_ORDER = [
  'id',
  'key',
  'type',
  'title',
  'status',
  'tested',
  'disabled',
  'intent',
  'condition',
  'outcome',
  'stops_run',
  'result',
  'summary',
  'handler',
  'purpose',
  'verifies_recovery',
  'verifies_change',
  'join_mode',
  'branches',
  'ports',
  'inputs',
  'outputs',
  'settings',
  'approval',
  'notify',
  'notified',
  'impl',
  'undo',
  'ref',
  'expanded_from',
  'origin',
  'subflow',
] as const;

/** Where a writer puts each key of an annotation (AFD-64): the text last, as it may run long. */
export const ANNOTATION_ORDER = [
  'id',
  'key',
  'kind',
  'on',
  'x',
  'y',
  'width',
  'height',
  'color',
  'size',
  'text',
] as const;

/** The keys that come after `key` in a node, for an insert that keeps NODE_ORDER. */
export function keysAfter(key: (typeof NODE_ORDER)[number]): string[] {
  return NODE_ORDER.slice(NODE_ORDER.indexOf(key) + 1);
}

/**
 * What a node is for in failure handling, in either format (AFD-52): format 2 calls it `purpose`,
 * format 1 `handler`, a name that reads like an Ansible handler.
 */
export function purposeOf(
  node: { purpose?: HandlerKind; handler?: HandlerKind } | undefined,
): HandlerKind | undefined {
  return node?.purpose ?? node?.handler;
}

/** The key a writer uses for it in this document's format. */
export function purposeKey(
  doc: Pick<FlowDocument, 'schema_version'> | undefined,
): 'purpose' | 'handler' {
  return formatOf(doc) >= 2 ? 'purpose' : 'handler';
}
