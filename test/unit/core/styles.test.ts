// AFD-36: the stylesheet split by area, with font sizes from the type scale only.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = join(__dirname, '../../../src/webview/styles');
const files = readdirSync(DIR).filter((f) => f.endsWith('.css') && f !== 'index.css');

describe('webview styles', () => {
  it('index.css imports every area file once, in name order (the cascade order)', () => {
    const index = readFileSync(join(DIR, 'index.css'), 'utf8');
    const imported = [...index.matchAll(/@import ["']\.\/([^"']+)["'];/g)].map((m) => m[1]);
    expect(imported).toEqual([...files].sort());
  });

  it('sets pixel font sizes only through the type scale tokens', () => {
    const literal = files.flatMap((f) =>
      [...readFileSync(join(DIR, f), 'utf8').matchAll(/font-size:\s*[0-9.]+px/g)].map(
        (m) => `${f}: ${m[0]}`,
      ),
    );
    expect(literal).toEqual([]);
    const base = readFileSync(join(DIR, '00-base.css'), 'utf8');
    expect(base).toContain('--afd-font-node-title:');
    expect(base).toContain('--afd-right-width: 320px;');
  });

  it("puts a field's @ menu in a row under the field, not over the help below it (AFD-360)", () => {
    const css = readFileSync(join(DIR, '14-node-properties-page.css'), 'utf8');
    const rule = /\.afd-chipfield > \.afd-ref-menu \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/position:\s*static/);
    expect(rule).toMatch(/flex:\s*1 0 100%/);
  });

  it('keeps every annotation rule on annotations (AFD-67: a bare .afd-section hid the panel dividers)', () => {
    const css = readFileSync(join(DIR, '21-annotations.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].flatMap((m) =>
      (m[1] ?? '').split(',').map((s) => s.trim()),
    );
    const loose = selectors.filter(
      (s) =>
        !/afd-annotation|afd-kind-|react-flow__node-annotation|afd-tie|afd-dim-annotations/.test(s),
    );
    expect(selectors.length).toBeGreaterThan(20);
    expect(loose).toEqual([]);
  });
});
