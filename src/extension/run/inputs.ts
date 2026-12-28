// Flow inputs for runs (AFD-37: shared by local runs, AWX launches and the lenses): given values,
// else remembered ones per flow in this workspace, else prompted; secrets typed hidden and never
// remembered (AFD-28).
import * as vscode from 'vscode';
import { flowInputSecret } from '../../core/flow/secretInput';
import type { FlowDocument } from '../../core/flow/types';
import { inputText, parseInput as readInput } from '../../core/run/launch';
import { inputPrompt, inputSuggestion } from '../../core/run/prompt';

export const inputsKey = (flowId: string) => `afd.inputs.${flowId}`;

export function parseInput(type: string | undefined, text: string): unknown {
  const t = text.trim();
  switch (type) {
    case 'host_list': {
      const read = readInput(type, t);
      // The prompt refused what does not read; a pattern of the inventory panel is one item.
      return 'error' in read ? [t] : read.value;
    }
    case 'integer':
      return Number(t);
    case 'boolean':
      return /^(true|yes|1)$/i.test(t);
    case 'list':
    case 'dict': {
      const read = readInput(type, t);
      return 'error' in read ? t : read.value;
    }
    default:
      return t;
  }
}

/**
 * Flow inputs: given values, else remembered ones (per flow, this workspace), else prompted. A
 * skeleton run (`check`) suggests localhost for hosts nobody gave yet (AFD-71).
 */
export async function collectInputs(
  doc: FlowDocument,
  given: Record<string, unknown> | undefined,
  state: vscode.Memento,
  check = false,
): Promise<Record<string, unknown> | undefined> {
  const remembered = state.get<Record<string, unknown>>(inputsKey(doc.flow.id), {});
  const values: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(doc.flow.inputs ?? {})) {
    if (given && name in given) {
      values[name] = given[name];
      continue;
    }
    if (given) {
      if (field?.default !== undefined) values[name] = field.default;
      continue;
    }
    const needed = field?.required || field?.type === 'host_list';
    if (!needed) {
      if (field?.default !== undefined) values[name] = remembered[name] ?? field.default;
      continue;
    }
    // Secret inputs (an imported vault value or prompt, AFD-28; the input's flag, AFD-442) are
    // typed hidden.
    const secret = flowInputSecret(doc, name);
    const start = secret ? undefined : inputSuggestion(field, remembered[name], check);
    const text = await vscode.window.showInputBox({
      title: `Run ${doc.flow.name}: input "${name}"`,
      prompt: inputPrompt(field?.type, secret, check, field?.description),
      value: inputText(start, field?.type),
      password: secret,
      ignoreFocusOut: true,
      validateInput: (v) => {
        if (!v.trim()) return 'Required';
        const read = field?.type === 'host_list' ? readInput('host_list', v) : undefined;
        return read && 'error' in read ? `Expected ${read.error}` : undefined;
      },
    });
    if (text === undefined) return undefined;
    // AFD-498: left as it was, it is the value it was, not what its text reads as.
    values[name] =
      start !== undefined &&
      field?.type !== 'host_list' &&
      (text === inputText(start) || (typeof start === 'string' && sameLine(text, start)))
        ? start
        : parseInput(field?.type, text);
  }
  // Remembered for the next run, except secrets: they are asked each time and never stored.
  const plain = ([k]: [string, unknown]) => !flowInputSecret(doc, k);
  const keep = Object.fromEntries(Object.entries(values).filter(plain));
  const old = Object.fromEntries(Object.entries(remembered).filter(plain));
  await state.update(inputsKey(doc.flow.id), { ...old, ...keep });
  return values;
}

/** AFD-512: the prompt has one line, so a text of several comes back without its line ends. */
const sameLine = (text: string, start: string): boolean =>
  start.includes('\n') && text.replace(/\s+/g, '') === start.replace(/\s+/g, '');

export { targetsOf } from '../../core/run/launch';
