export type TerminalTarget =
  | { jobId: string; agentId?: never; workdir?: never }
  | { agentId: string; workdir?: string; jobId?: never };

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalTicket {
  id: string;
  workdir: string;
}

export type TerminalServerMessage =
  | { type: 'ready'; workdir: string; shell: string }
  | { type: 'exit'; exitCode: number }
  | { type: 'error'; message: string };
