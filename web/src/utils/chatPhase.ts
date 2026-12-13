export type ChatPreparationPhase = 'starting' | 'reconnecting' | 'loading_history' | 'thinking';

// The provider reports preparation phases before the timeline receives output.
export function backendPhaseKind(phase: string | undefined): ChatPreparationPhase | null {
  switch (phase) {
    case 'starting':
    case 'reconnecting':
    case 'loading_history':
    case 'thinking':
      return phase;
    default:
      return null;
  }
}
