export interface WorkspaceInfo {
  id: string;
  title: string;
  description: string;
  workdir: string;
  defaultAIProvider?: string;
  defaultModel?: string;
  defaultThoughtLevel?: string;
  avatarUrl?: string;
  agent?: boolean;
  color?: string;
  favorite?: boolean;
  sortOrder?: number;
}

export interface WorkspaceRecord extends WorkspaceInfo {
  version: number;
  favorite: boolean;
  sortOrder: number;
}

export interface JobAgentIdentity {
  id: string;
  name: string;
  color?: string;
  avatarUrl?: string;
  deleted?: boolean;
}
