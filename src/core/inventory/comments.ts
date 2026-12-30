// AFD-563: the comments of an inventory file, each with the key it is about, so that a host moved to
// another group takes its own along.
import { Lexer } from 'yaml';

export interface Comment {
  text: string;
  line: number;
  /** The key on its line, or on the next line with one for a comment on a line of its own. */
  key?: string;
  /** Behind something on its line. */
  behind: boolean;
}

const SCALAR = '\x1f';
const MARKS = new Set([SCALAR, '\x02', '\x18']);

/** The key a line of YAML starts with. */
export function lineKey(line: string | undefined): string | undefined {
  const key = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s"'#{[][^#]*?))\s*:(?:\s|$)/.exec(line ?? '');
  return key?.[1] ?? key?.[2] ?? key?.[3];
}

/** The comments of a YAML text; a `#` in a quoted or literal text is none. */
export function yamlComments(text: string): Comment[] {
  const lines = text.split('\n');
  const out: Comment[] = [];
  let line = 0;
  let scalar = false;
  for (const token of new Lexer().lex(text)) {
    // The lexer's own marks take no place in the text; this one says that a scalar follows.
    if (MARKS.has(token)) {
      scalar = token === SCALAR;
      continue;
    }
    if (token.startsWith('#') && !scalar) {
      const behind = !/^\s*#/.test(lines[line] ?? '');
      let at = line;
      while (!behind && /^\s*(#.*)?$/.test(lines[at] ?? 'x')) at++;
      out.push({ text: token.trimEnd(), line, key: lineKey(lines[at]), behind });
    }
    scalar = false;
    line += token.split('\n').length - 1;
  }
  return out;
}
