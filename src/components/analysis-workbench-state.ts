export interface GraphAutoLoadState {
  scope: string | null;
  attemptedScope: string | null;
  hasGraph: boolean;
  loading: boolean;
  error: string;
}

export function shouldAutoLoadGraph(state: GraphAutoLoadState): boolean {
  return state.scope !== null &&
    state.scope !== state.attemptedScope &&
    !state.hasGraph &&
    !state.loading &&
    state.error.length === 0;
}

export function resetCursorHistory(cursors: Set<string>): void {
  cursors.clear();
}

export function emptyGraphRequestState() {
  return { graph: null, loading: false, error: "" } as const;
}
