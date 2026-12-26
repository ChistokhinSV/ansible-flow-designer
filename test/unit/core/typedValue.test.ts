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

  it('digits a number cannot hold are kept as text, also over a number (AFD-514)', () => {
    for (const text of ['12345678901234567.5', '-0.12345678901234567891', '9007199254740993.0'])
      expect(typedValue(text, 5)).toBe(text);
    expect(typedValue('1234567890123.25', 5)).toBe(1234567890123.25);
    expect(typedValue('0.0000001', 5)).toBe(1e-7);
    expect(typedValue('0.1234567890123456', 5)).toBe(0.1234567890123456);
    expect(typedValue('100000000000000000000.0', 5)).toBe(1e20);
    expect(typedValue('-2.0', 5)).toBe(-2);
  });

  it('a lone = or << is quoted: without quotes Ansible refuses the whole file', () => {
    const values = { a: '=', b: '<<', c: ['='], d: 'x=y' };
    expect(stringifyAnsible(values)).toBe('a: "="\nb: "<<"\nc:\n  - "="\nd: x=y\n');
    expect(parseAnsibleValue(stringifyAnsible(values))).toEqual(values);
  });
});
