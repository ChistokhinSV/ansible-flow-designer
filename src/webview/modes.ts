// The canvas modes and what each is for (AFD-71). AFD-83: the same words show over the canvas in
// Code and Run, where round 1's participant read the switch as stages of designing (P11).
import type { Mode } from './store';

/** AFD-71: each mode says what it is for. */
export const MODES = [
  {
    id: 'design',
    label: 'Design',
    hint: 'Draw the flow: steps, wires, and what happens when a step fails',
  },
  {
    id: 'code',
    label: 'Code',
    hint: 'What each step runs, and where the code differs from the design',
  },
  {
    id: 'run',
    label: 'Run',
    hint: 'The last run on the canvas: how many hosts took each wire, and which steps failed',
  },
] as { id: Mode; label: string; hint: string; soon?: string }[];

/**
 * AFD-455: what Code mode lets a person change, in one wording. The caption over the canvas and
 * the reasons on disabled actions said it three ways, one of them that nothing could be changed.
 */
export const CODE_READS = 'The graph only reads here. Bindings and task settings can be changed.';
export const RUN_READS = 'The graph only reads here; Design changes it.';
