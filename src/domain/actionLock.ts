export interface ActionLock {
  /** Runs one action at a time. A second one is refused, not queued, so nothing is sent twice. */
  run<T>(action: () => Promise<T>): Promise<T>;
}

export function createActionLock(onBusyChange: (busy: boolean) => void): ActionLock {
  let busy = false;
  return {
    async run(action) {
      if (busy) {
        throw new Error("Another action is still running. Wait for its result, then try again.");
      }
      busy = true;
      onBusyChange(true);
      try {
        return await action();
      } finally {
        busy = false;
        onBusyChange(false);
      }
    },
  };
}
