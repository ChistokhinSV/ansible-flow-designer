import * as vscode from 'vscode';

/** Whether to run beside an earlier run that still goes on. Enter and Escape both start nothing. */
export async function askBeside(words: string): Promise<boolean> {
  const go = 'Run Anyway';
  const detail = 'Both would work on the same devices at the same time.';
  // The first one is what Enter presses; the Cancel that VS Code adds never is.
  const options = { modal: true, detail };
  return (await vscode.window.showWarningMessage(words, options, 'Do Not Run', go)) === go;
}
