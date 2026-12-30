// The runs a stop reaches (AFD-39), by flow. AFD-564: a run is here from the moment it is asked for,
// not only once its process goes: the inventory is read, questions are asked and an SSH host gets
// its copy before that, and a Stop in between must hold.

export class GoingRuns {
  private readonly going = new Map<string, Set<() => Promise<void>>>();

  constructor(private readonly changed: (any: boolean) => void = () => undefined) {}

  /** Registers how to stop a run of a flow; the function returned takes it out again. */
  add(flow: string, stop: () => Promise<void>): () => void {
    const stops = this.going.get(flow) ?? new Set();
    // A function of its own: the same stop may be registered twice.
    const own = () => stop();
    stops.add(own);
    this.going.set(flow, stops);
    this.changed(true);
    return () => {
      stops.delete(own);
      if (stops.size === 0 && this.going.get(flow) === stops) this.going.delete(flow);
      this.changed(this.going.size > 0);
    };
  }

  /** A run being prepared: `signal` aborts when it is stopped before it is there. */
  prepare(flow: string): { signal: AbortSignal; done: () => void } {
    const asked = new AbortController();
    return { signal: asked.signal, done: this.add(flow, async () => asked.abort()) };
  }

  /**
   * Stops the run of `flow`, or the only flow's when none is named: `none` (nothing to stop) or
   * `which` (several flows, none named) say that nothing was done.
   */
  async stop(flow?: string): Promise<'stopped' | 'none' | 'which'> {
    const stops = flow
      ? this.going.get(flow)
      : this.going.size === 1
        ? [...this.going.values()][0]
        : undefined;
    if (!stops) return this.going.size > 1 && !flow ? 'which' : 'none';
    await Promise.all([...stops].map((s) => s()));
    return 'stopped';
  }
}
