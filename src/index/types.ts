export type SyncStatus = 'synced' | 'pending' | 'failed';
export type JobStatus = 'pending' | 'done' | 'failed' | 'cancelled';

export interface SessionRecord {
  conversationId: string;
  projectId: string | null;
  projectName: string | null;
  gitBranch: string | null;
  liveTitle: string | null;
  lastAutoTitle: string | null;
  pendingAutoTitle: string | null;
  remoteSummary: string | null;
  locked: boolean;
  ephemeral: boolean;
  stage: number;
  rev: number;
  lastRenamedTurn: number;
  lastPromptedTurn: number;
  pinned: boolean;
  starred: boolean;
  archived: boolean;
  tags: string[];
  groupId: string | null;
  firstPrompt: string | null;
  outcomeSummary: string | null;
  userNote: string | null;
  touchedFiles: string[];
  entities: string[];
  syncStatus: SyncStatus;
  syncError: string | null;
  userTurnCount: number;
  updatedAt: string;
}

export interface SnapshotEntry {
  snapshotId?: string;
  conversationId: string;
  prevTitle: string | null;
  newTitle: string | null;
  prevTags: string[];
  prevLocked?: boolean;
  prevStage?: number;
  prevLastAutoTitle?: string | null;
  sourceKind?: string | null;
  createdAt?: string;
}

export interface SnapshotBatchSummary {
  snapshotId: string;
  createdAt: string;
  entryCount: number;
  sourceKind?: string | null;
}

export interface PendingJobRecord {
  jobId: string;
  payload: unknown;
  status: string;
  summary: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface PolledRemoteSessionRow {
  conversationId: string;
  projectId?: string | null;
  liveTitle: string | null;
  remoteSummary: string | null;
  locked?: boolean;
  pinned?: boolean;
  starred?: boolean;
  archived?: boolean;
  tags?: string[];
  groupId?: string | null;
  updatedAt: string;
}
