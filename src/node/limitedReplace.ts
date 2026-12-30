// AFD-557: a regular expression that backtracks without end, (a+)+$, stops the program it runs in:
// the tool server answered nothing until it was restarted. V8 ends a script at its time limit, also
// inside an expression, so a tool's replacements run in one.
import { createContext, runInContext } from 'node:vm';

/** Replaces in one text after another, all within `ms`; undefined once the time is over. */
export function limitedReplace(
  ms = 2000,
): (s: string, re: RegExp, to: string) => string | undefined {
  const box = createContext({ s: '', re: '', flags: '', to: '' });
  let left = ms;
  return (s, re, to) => {
    if (left <= 0) return undefined;
    Object.assign(box, { s, re: re.source, flags: re.flags, to });
    const from = performance.now();
    try {
      return runInContext('s.replace(new RegExp(re, flags), to)', box, {
        timeout: Math.max(1, Math.ceil(left)),
      }) as string;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw e;
      left = 0;
      return undefined;
    } finally {
      left -= performance.now() - from;
    }
  };
}
