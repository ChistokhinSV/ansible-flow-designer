// AFD-499: words of a variable's name that say it holds a secret, beside the names listed in
// `edit.ts` (SECRET_NAME): Ansible's own `ansible_ssh_pass`, `enablePwd`, `ospf_psk`. Ansible Flow
// Server hides these too, so the editor's tools and the server's pages hide the same variables.
const SECRET_WORDS = new Set([
  'pass',
  'passes',
  'passphrase',
  'passphrases',
  'passcode',
  'pwd',
  'pw',
  'psk',
  'authorization',
  'bearer',
]);
/** Words that only end like a password (`sshpass` and `vaultpass` do say one). */
const NOT_A_PASS = new Set(['bypass', 'compass', 'encompass', 'surpass', 'trespass', 'underpass']);

/** Whether a word of the name says it holds a secret. */
export function secretWord(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return words.some(
    (w, i) =>
      SECRET_WORDS.has(w) ||
      // Not `creds`, a map whose own names say.
      (/^(cred|credentials)$/.test(w) && i === words.length - 1) ||
      (w.endsWith('pass') && !NOT_A_PASS.has(w)) ||
      // SNMP's community is a password; BGP's is a route tag.
      (/^communit(y|ies)$/.test(w) && !words.includes('bgp')),
  );
}

/**
 * Whether a dict or list written as text (`{'ansible_ssh_pass': 'x'}`) has a key that `secret`
 * takes for one. Name by name: one pattern for the whole took minutes on a long value.
 */
export function secretInLiteral(text: string, secret: (name: string) => boolean): boolean {
  if (!/^\s*[[{]/.test(text)) return false;
  for (const [, name = ''] of text.matchAll(/(?<![\w.-])([\w.-]+)["']?\s*:/g))
    if (secret(name)) return true;
  return false;
}
