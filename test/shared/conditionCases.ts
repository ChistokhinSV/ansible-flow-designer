// Conditions with backslashes, quotes and braces: a decision must answer as the same text does as a
// step's `when:`. The answers are the ones `when:` gave on ansible-core 2.19, 2.20 and 2.21.
const r = String.raw;

/** What the hosts have, as facts. */
export const VALUES: Record<string, unknown> = {
  ver: '17.9.4',
  path: r`C:\temp`,
  tabbed: 'a\tb',
  percent: 'x %} }} y',
  shown: 'Interface Status\nGi0/1 up\nGi0/2 down\nGi0/3 up\n',
  quoted: "it's",
};

export const CONDITIONS: [condition: string, holds: boolean][] = [
  [r`shown.split('\n') | length > 2`, true],
  [r`'\n' in shown`, true],
  [r`'\t' in tabbed`, true],
  [r`"\x55p" | lower in shown`, true],
  [r`ver is match('^\d+')`, true],
  [r`ver is match('^\\d+')`, true],
  [r`ver is search('\.4')`, true],
  [r`ver is search("\\.4")`, true],
  [r`path == 'C:\\temp'`, true],
  [r`path == 'C:\temp'`, false],
  [r`shown | regex_replace('(Gi)(0)', '\1') is search('Gi/')`, false],
  [r`shown | regex_replace('(Gi)(0)', '\\1') is search('Gi/')`, true],
  [r`quoted == 'it\'s'`, true],
  [r`quoted == 'it\'s' and '}}' in percent`, true],
  // A value that may be a text has a branch of its own in the code.
  [r`(shown.split('\n') | length > 2) if ver else false`, true],
  // In braces Ansible keeps the backslashes as they are written, in a `when:` too.
  [r`{{ ver is match('^\d+') }}`, true],
  [r`{{ '\n' in shown }}`, false],
  // Without a backslash.
  [r`'%}' in percent`, true],
  [r`percent is search('}}')`, true],
  [r`'{{' in percent`, false],
  [r`ver is version('17.10', '<')`, true],
];
