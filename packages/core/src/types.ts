export const TEAM_STATUSES = [
  "planned",
  "running",
  "blocked",
  "review",
  "done",
] as const;

export type TeamStatus = (typeof TEAM_STATUSES)[number];

export interface TeamSession {
  role: string;
  title: string;
  sessionID?: string;
  branch: string;
  directory: string;
  status: TeamStatus;
  current: string;
  blocker: string;
  updatedAt: string;
  prompted?: boolean;
  attachmentCount?: number;
}

export interface TeamState {
  version: 1;
  base: string;
  projectRoot: string;
  updatedAt: string;
  sessions: TeamSession[];
  decisions?: Array<Record<string, unknown>>;
}

export interface WorkstreamPlan {
  role: string;
  title: string;
  deliverable: string;
  files: string[];
  dependencies?: string[];
  acceptance: string[];
}

export interface RiskPlan {
  risk: string;
  signal?: string;
  response: string;
  owner?: string;
}

export interface TeamPlan {
  goal: string;
  acceptance: string[];
  nonGoals?: string[];
  milestones?: string[];
  workstreams: WorkstreamPlan[];
  risks?: RiskPlan[];
  communication?: string;
}

export interface SessionStateSnapshot {
  session: TeamSession;
  final: boolean;
  running: boolean;
  needsDecision: boolean;
}

export interface TeamAdapter {
  readonly id: string;
  listSessions(): Promise<Array<{ id: string; title: string; projectID?: string }>>;
  createSession(input: {
    title: string;
    directory: string;
    agent?: string;
  }): Promise<{ id: string }>;
  promptSession(input: {
    sessionID: string;
    text: string;
    files?: Array<{ uri: string; name?: string }>;
  }): Promise<void>;
  moveSession(input: { sessionID: string; directory: string }): Promise<void>;
}
