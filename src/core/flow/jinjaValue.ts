// Values written into Jinja expressions, for the engine and for commands that write one.

/** A YAML value as a Jinja literal: strings quoted, null as none, lists and dicts element-wise. */
export function jinjaValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string')
    return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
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
