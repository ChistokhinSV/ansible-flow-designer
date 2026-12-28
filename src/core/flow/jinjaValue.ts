// Values written into Jinja expressions, for the engine and for commands that write one.

/**
 * A text as a Jinja expression that gives exactly it, for use inside `{{ }}` (R2T5-13). Ansible
 * keeps the backslashes of a string there as they are written, so none can escape anything: a text
 * with both kinds of quotes is joined from parts. `'%c' % 92` is a backslash at the end of a part,
 * where it would take the quote with it; 13 a carriage return, which Jinja reads as a line feed.
 */
function jinjaText(text: string): string {
  const parts = text.match(/\r|[^\r']+(?=\r|$)|[^\r"]+(?=\r|$)|[^\r']+|[^\r"]+/g) ?? [''];
  const out = parts.flatMap((part) => {
    if (part === '\r') return ["'%c' % 13"];
    const open = (/\\*$/.exec(part)?.[0].length ?? 0) % 2 === 1;
    const body = open ? part.slice(0, -1) : part;
    const quote = body.includes("'") ? '"' : "'";
    return [...(body || !open ? [`${quote}${body}${quote}`] : []), ...(open ? ["'%c' % 92"] : [])];
  });
  return out.length === 1 && !out[0]?.startsWith("'%c' %")
    ? (out[0] as string)
    : `(${out.join(' ~ ')})`;
}

/** A YAML value as a Jinja literal: strings quoted, null as none, lists and dicts element-wise. */
export function jinjaValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string') return jinjaText(value);
  // `.inf` and `.nan`: Jinja has no word for them.
  if (typeof value === 'number' && !Number.isFinite(value))
    return `('${String(value).replace('Infinity', 'inf').toLowerCase()}' | float)`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(jinjaValue).join(', ')}]`;
  if (typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${jinjaValue(k)}: ${jinjaValue(v)}`)
      .join(', ')}}`;
  return 'none';
}

/**
 * AFD-428: a default as the argument of `default(...)`. A default that holds a template (a role's
 * `seed_hosts: "{{ groups['lab'] }}"`, an image name with `{{ version }}` in it) is written as the
 * expression it stands for: as a quoted text it was never rendered, since Ansible does not template
 * the result of an expression again. A whole template keeps its value's type; text around
 * templates is joined. Blocks and comments ({% %}, {# #}) cannot be an expression and stay text.
 */
export function defaultExpr(value: unknown): string {
  if (typeof value === 'string') {
    if (!value.includes('{{') || /\{[%#]/.test(value)) return jinjaValue(value);
    const parts: string[] = [];
    let at = 0;
    for (const m of value.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
      if (m.index > at) parts.push(jinjaValue(value.slice(at, m.index)));
      parts.push(`(${(m[1] ?? '').trim()})`);
      at = m.index + m[0].length;
    }
    if (!parts.length) return jinjaValue(value);
    if (at < value.length) parts.push(jinjaValue(value.slice(at)));
    return parts.length === 1 ? (parts[0] as string) : `(${parts.join(' ~ ')})`;
  }
  if (Array.isArray(value)) return `[${value.map(defaultExpr).join(', ')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${jinjaValue(k)}: ${defaultExpr(v)}`)
      .join(', ')}}`;
  return jinjaValue(value);
}
