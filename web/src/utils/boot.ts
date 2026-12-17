export interface BootRuntime {
  stage: (name: string, detail?: string) => void;
  fail: (label: string, detail: unknown) => void;
  complete: () => void;
  clearAppCache: () => void;
  diagnosticId: string;
}

declare global {
  interface Window {
    __sophiaBoot?: BootRuntime;
  }
}

export function markBootStage(name: string, detail?: string): void {
  window.__sophiaBoot?.stage(name, detail);
}

export function reportBootFailure(label: string, detail: unknown): void {
  window.__sophiaBoot?.fail(label, detail);
}

export function completeBoot(): void {
  window.__sophiaBoot?.complete();
}
