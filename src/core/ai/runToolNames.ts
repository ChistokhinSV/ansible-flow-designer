// AFD-398 (ADR-0041): the run tools by name, and what a host offers the handlers for them. Kept
// apart from runTools.ts (their words and checks), which VS Code and the MCP server load only when
// an agent first calls a run tool: the bundles that load at start stay within their budgets.

export const RUN_TOOLS = [
  'flow_run_check',
  'flow_run_launch',
  'flow_run_status',
  'flow_run_step',
  'flow_run_inspect',
] as const;
export type RunToolName = (typeof RUN_TOOLS)[number];
export const isRunTool = (name: string): name is RunToolName =>
  (RUN_TOOLS as readonly string[]).includes(name);

export interface RunToolResult {
  text: string;
  isError?: boolean;
}

/** The facts a launch's confirmation names. */
export interface RunPreview {
  path: string;
  environment?: string;
  hosts?: number;
  /** In the way: the launch will refuse (said in the confirmation too). */
  blocked?: boolean;
  /** Steps it cannot be known of whether they change something in a check run (AFD-486). */
  unchecked?: string[];
}

/** What a host that runs flows for agents offers the tool handlers (FlowIO.runs). */
export interface RunTools {
  call(name: RunToolName, input: Record<string, unknown>): Promise<RunToolResult>;
  /**
   * VS Code's confirmation of a launch or a step: a title and Markdown naming what runs;
   * undefined when there is nothing to confirm.
   */
  confirmation?(
    name: RunToolName,
    input: Record<string, unknown>,
  ): Promise<{ title: string; message: string } | undefined>;
}

/** afd.ai.runTimeout in minutes: 15 unless a whole number from 1 to 60. */
export function runMinutes(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 60
    ? value
    : 15;
}

export const NOT_HERE =
  'Running flows is not offered here: the flow tools of this host only read and write flows.';
