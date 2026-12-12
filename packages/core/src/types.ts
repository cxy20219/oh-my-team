export const TEAM_STATUSES = [
  "planned",
  "running",
  "blocked",
  "review",
  "done",
] as const;

export type TeamStatus = (typeof TEAM_STATUSES)[number];

export type PermissionEffect = "allow" | "deny" | "ask";

export interface RolePermission {
  action: string;
  resource: string;
  effect: PermissionEffect;
}

export interface RoleSpec {
  role: string;
  title: string;
  description?: string;
  color?: string;
  instructions?: string;
  agent?: string;
  model?: {
    providerID: string;
    id: string;
    variant?: string;
  };
  hidden?: boolean;
  permissions?: RolePermission[];
}

export interface TeamSession {
  role: string;
  title: string;
  agent?: string;
  agentManaged?: boolean;
  sessionID?: string;
  branch: string;
  directory: string;
  status: TeamStatus;
  current: string;
  blocker: string;
  promptedAt?: string;
  updatedAt: string;
  prompted?: boolean;
  attachmentCount?: number;
  /** Last wake notification decided for this session (dedupe across events). */
  notifiedAt?: string;
  notifiedStatus?: "review" | "blocked";
  /** Last worker activity observed; reopens completion after a review/blocked wake. */
  lastActivityAt?: string;
}

export interface TeamState {
  version: 1;
  base: string;
  projectRoot: string;
  updatedAt: string;
  sessions: TeamSession[];
  decisions?: Array<Record<string, unknown>>;
  /** Chief session that spawned the workers; wake notifications go here. */
  managerSessionID?: string;
}

export interface WorkstreamPlan {
  role: string;
  title: string;
  agent?: string;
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
