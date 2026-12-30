// AFD-560: decisions whose backslashes read otherwise up to 1.3 (every one kept as written) than in a
// `when:`. The answers are Ansible's, on ansible-core 2.19, 2.20 and 2.21: [condition, up to 1.3,
// as a `when:`, now]; `e` where it gives none (the condition is refused, or the regex is wrong).
const r = String.raw;
type Answer = boolean | 'e';

/** What the hosts have, as facts. */
export const TEXTS: Record<string, unknown> = {
  shown: 'IOS 17.3\nGi0/1 up\nGi0/1 up',
  dir: r`C:\temp`,
  users: r`C:\Users\dana`,
  boot: r`C:\bin`,
  share: r`\\srv01\share`,
  account: r`LAB\admin`,
  person: r`LAB\nadia`,
  saver: r`CORP\backup`,
  tabbed: 'a\tb',
  page: 'one\fTwo',
  dotless: 'IOS 17x3',
};

export const BACKSLASHES: [condition: string, before: Answer, when: Answer, now: Answer][] = [
  // An escape nobody means: as up to 1.3.
  [r`shown is search('\bIOS\b')`, true, false, true],
  [r`shown is not search("\bIOS\b")`, false, true, false],
  [r`shown is search '\bIOS'`, true, false, true],
  [r`[shown] | select('search', '\bIOS\b') | length == 1`, true, false, true],
  [r`shown | regex_findall('\bGi') | length == 2`, true, false, true],
  [r`shown | regex_replace('^IOS (\d+)[^$]*', '\1') is search('^17')`, true, false, true],
  [r`shown | regex_search('IOS (\d+)', '\1') == ['17']`, true, 'e', true],
  [r`shown is search('(Gi0/1) up\n\1')`, true, false, true],
  [r`dotless is search('17\x2e3')`, false, true, false],
  [r`dotless is search('17\0563')`, false, true, false],
  [r`boot == 'C:\bin'`, true, false, true],
  [r`dir == 'C:\temp'`, true, false, true],
  [r`dir is match('^C:\\temp')`, true, false, true],
  [r`users == 'C:\Users\dana'`, true, 'e', true],
  [r`'\Users' in users`, true, 'e', true],
  [r`share == '\\srv01\share'`, true, false, true],
  [r`account == 'LAB\admin'`, true, false, true],
  [r`shown is search('\b17\.3\n')`, true, false, true],
  [r`[dir] | map('regex_search', 'C:\\temp') | list == [dir]`, true, false, true],
  [r`[shown] | map('regex_replace', '\bIOS\b', 'NX') | first is search('^NX')`, true, false, true],
  // What a `when:` reads is right.
  [r`shown is search('IOS \\d+')`, false, true, true],
  [r`shown is search('\\bIOS\\b')`, false, true, true],
  [r`shown | regex_replace('IOS (\\d+).*', '\\1') is search('^17')`, false, true, true],
  [r`shown.split('\n') | length == 3`, false, true, true],
  [r`'\t' in tabbed`, false, true, true],
  [r`'\f' in page`, false, true, true],
  [r`'\x54wo' in page`, false, true, true],
  [r`dir == 'C:\\temp'`, false, true, true],
  [r`dir is match('C:\\\\temp')`, false, true, true],
  [r`share == '\\\\srv01\\share'`, false, true, true],
  [r`shown == 'it\'s'`, false, false, false],
  // Told, and read as a `when:` does: the text says neither.
  [r`person == 'LAB\nadia'`, true, false, false],
  [r`person is search('LAB\\nadia')`, true, false, false],
  [r`share is match('\\\\srv01')`, true, false, false],
  [r`saver is search('CORP\\backup')`, true, false, false],
  [r`saver is match('^CORP\\.*$')`, true, false, false],
  [r`dir is match('[A-Z]:\\t')`, true, false, false],
  // No difference.
  [r`shown is search('IOS \d+\.3')`, true, true, true],
  [r`shown is search('17\.3\nGi')`, true, true, true],
  [r`tabbed is search('a\tb')`, true, true, true],
  [r`page is search('\fTwo')`, true, true, true],
  [r`page is search('\x54wo')`, true, true, true],
];
