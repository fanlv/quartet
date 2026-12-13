export interface AgentSummary {
  id: string;
  title: string;
  description: string;
  workdir: string;
  defaultAIProvider?: string;
  defaultModel?: string;
  defaultThoughtLevel?: string;
  avatarUrl?: string;
  isMain?: boolean;
  color?: string;
  favorite?: boolean;
  sortOrder?: number;
}

export interface AgentRecord extends AgentSummary {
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
