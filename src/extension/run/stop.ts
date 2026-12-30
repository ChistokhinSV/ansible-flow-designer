// Runs that can be stopped (AFD-39): a local run's terminal task, or the job or workflow an AWX
// launch follows, from when they are asked for. `afd.running` tells the Command Palette when Stop
// Run applies.
import * as vscode from 'vscode';
import { GoingRuns } from '../../node/run/goingRuns';

const going = new GoingRuns(
  (any) => void vscode.commands.executeCommand('setContext', 'afd.running', any),
);

/** Registers how to stop the run of a flow; dispose it when the run ends. */
export function runStarted(flow: vscode.Uri, stop: () => Promise<void>): vscode.Disposable {
  return { dispose: going.add(flow.toString(), stop) };
}

/** AFD-564: a run being prepared: `signal` aborts when Stop comes before it started. */
export const runPreparing = (flow: vscode.Uri) => going.prepare(flow.toString());

/**
 * Stops the run of `flow`, or the only run going when no flow is named. Returns what it did, for
 * the message: `stopped`, `none` (nothing running) or `which` (several runs, none named).
 */
export const stopRun = (flow?: vscode.Uri) => going.stop(flow?.toString());
