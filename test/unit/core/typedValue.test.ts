// AFD-507: what is typed over a value, and written where Ansible reads it back.
import { describe, expect, it } from 'vitest';
import { parseAnsibleValue, stringifyAnsible } from '../../../src/core/yaml/ansible';
import { typedValue } from '../../../src/core/yaml/typed';

describe('typed values', () => {
  it('a version typed over a number keeps its last zero; 2.0 over a number is a number', () => {
    expect(typedValue('1.10', 1.9)).toBe('1.10');
    expect(typedValue('2.0', 5)).toBe(2);
    expect(typedValue('2.5', 5)).toBe(2.5);
    expect(typedValue('1.05', 5)).toBe(1.05);
  });

  it('a lone = or << is quoted: without quotes Ansible refuses the whole file', () => {
    const values = { a: '=', b: '<<', c: ['='], d: 'x=y' };
    expect(stringifyAnsible(values)).toBe('a: "="\nb: "<<"\nc:\n  - "="\nd: x=y\n');
    expect(parseAnsibleValue(stringifyAnsible(values))).toEqual(values);
  });
});
