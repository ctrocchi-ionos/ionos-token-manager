/** Undo steps for a multi-step IONOS flow, run last-in first-out. A failing step is recorded and the rest still run. */
export class Rollback {
  private steps: Array<{ name: string; fn: () => Promise<void> }> = [];

  add(name: string, fn: () => Promise<void>) {
    this.steps.unshift({ name, fn }); // LIFO
  }

  async execute(): Promise<string[]> {
    const results: string[] = [];
    for (const step of this.steps) {
      try {
        await step.fn();
        results.push(`${step.name}: OK`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'unknown';
        results.push(`${step.name}: FAILED (${msg})`);
        console.error(`Rollback step "${step.name}" failed:`, msg);
      }
    }
    return results;
  }
}
