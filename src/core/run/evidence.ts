// AFD-473: an approval's evidence in one line, as the canvas shows it beside Approve and Reject:
// which earlier check this run is compared with and what differs. The host's page has the whole
// comparison; this line only names the facts, never their values (a secret input among them).
import type { ApprovalEvidence } from '../protocol';

/** The facts Ansible Flow Server compares, in the order and words a person reads them. */
const FACTS: [key: string, words: string][] = [
  ['commit', 'commit'],
  ['inputs', 'inputs'],
  ['selection', 'hosts asked for'],
  ['devices', 'devices'],
  ['inventory', 'inventory'],
];

const list = (words: string[]) =>
  words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;

/** What the evidence says, in a sentence; undefined when there is none to say. */
export function evidenceText(e: ApprovalEvidence | undefined): string | undefined {
  if (!e) return undefined;
  if (e.state === 'legacy') return 'The evidence was not recorded.';
  const check = e.checkRun;
  if (!check)
    return e.state === 'unverifiable'
      ? `The earlier check could not be read${e.why ? `: ${e.why}` : ''}.`
      : `No earlier check to compare with${e.why ? `: ${e.why}` : ''}.`;
  const compared = check.compared ?? {};
  const of = (is: 'differs' | 'not verified') =>
    FACTS.filter(([key]) => compared[key]?.is === is).map(([, words]) => words);
  const differs = of('differs');
  const unknown = of('not verified');
  const said = [
    differs.length ? `${list(differs)} ${differs.length === 1 ? 'differs' : 'differ'}` : '',
    unknown.length ? `${list(unknown)} not verified` : '',
  ].filter(Boolean);
  const read = e.state === 'current' ? ' (read now)' : '';
  return `Compared with check ${check.number}${read}: ${said.length ? said.join('; ') : 'the same'}.`;
}
