// The extension's log (AFD-32): one "Ansible Flow" output channel with VS Code's log levels.
// The probe's lifecycle and stderr go here first; other areas move to it in AFD-37.
import * as vscode from 'vscode';

let channel: vscode.LogOutputChannel | undefined;

export function logChannel(): vscode.LogOutputChannel {
  channel ??= vscode.window.createOutputChannel('Ansible Flow', { log: true });
  return channel;
}

/**
 * R4T7-12: notes to read one by one, after `text`: a notification and a pick list cut a long line,
 * so Show notes puts each on a line of its own in the log, which wraps. One short note is said at
 * once.
 */
export async function tellNotes(text: string, notes: readonly string[]): Promise<void> {
  if (!notes.length) return void vscode.window.showInformationMessage(text);
  const [first = ''] = notes;
  if (notes.length === 1 && first.length <= 90)
    return void vscode.window.showInformationMessage(`${text}. ${first}`);
  const show = 'Show notes';
  if ((await vscode.window.showInformationMessage(text, show)) !== show) return;
  const log = logChannel();
  // Warnings, so that the log's level does not hide them.
  log.warn(text);
  for (const n of notes) log.warn(n);
  log.show(true);
}
