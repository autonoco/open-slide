export const AGENT_PROVIDER_IDS = ['claude', 'codex', 'openclaw'] as const;

export type AgentProviderId = (typeof AGENT_PROVIDER_IDS)[number];

export const AGENT_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export type AgentEffort = (typeof AGENT_EFFORTS)[number];

export const AGENT_PERMISSION_MODES = ['supervised', 'acceptEdits', 'auto', 'fullAccess'] as const;

export type AgentPermissionMode = (typeof AGENT_PERMISSION_MODES)[number];

export function isAgentPermissionMode(value: unknown): value is AgentPermissionMode {
  return typeof value === 'string' && (AGENT_PERMISSION_MODES as readonly string[]).includes(value);
}

export function isAgentProviderId(value: unknown): value is AgentProviderId {
  return typeof value === 'string' && (AGENT_PROVIDER_IDS as readonly string[]).includes(value);
}

export function isAgentEffort(value: unknown): value is AgentEffort {
  return typeof value === 'string' && (AGENT_EFFORTS as readonly string[]).includes(value);
}

export type AgentModelOption = {
  // Empty when the option stands for the CLI's own default model.
  id: string;
  label: string;
  efforts: AgentEffort[];
};

export type AgentProviderStatus = {
  id: AgentProviderId;
  name: string;
  sdkPackage: string;
  sdkVersion: string | null;
  cliCommand: string;
  cliFound: boolean;
  cliVersion: string | null;
  ready: boolean;
  models: AgentModelOption[];
};

// A hosted workspace's agent as it presents itself. The avatar is an https URL or an image data URL.
export type HostedAgentIdentity = { name: string; avatarUrl?: string };

export type AgentStatus = {
  enabled: boolean;
  packageManager: string;
  providers: AgentProviderStatus[];
};

type AgentQuestionOption = { label: string; description?: string };

export type AgentQuestion = {
  header: string;
  question: string;
  options: AgentQuestionOption[];
  multiSelect: boolean;
};

export type AgentItem =
  | {
      kind: 'user';
      id: string;
      ts: string;
      text: string;
      // The provider history point just before this message, so editing it
      // can rewind the agent's conversation there.
      resumeAt?: string;
      newDeck?: boolean;
    }
  | { kind: 'assistant'; id: string; ts: string; text: string; streaming: boolean }
  | {
      kind: 'tool';
      id: string;
      ts: string;
      name: string;
      title: string;
      detail: string | null;
      status: 'running' | 'done' | 'error';
    }
  | {
      kind: 'question';
      id: string;
      ts: string;
      questions: AgentQuestion[];
      answers: Record<string, string> | null;
      status: 'pending' | 'answered' | 'cancelled';
    }
  | {
      kind: 'permission';
      id: string;
      ts: string;
      tool: string;
      title: string;
      detail: string | null;
      status: 'pending' | 'allowed' | 'denied';
    }
  | { kind: 'error'; id: string; ts: string; text: string }
  | {
      kind: 'result';
      id: string;
      ts: string;
      durationMs: number | null;
      costUsd: number | null;
      aborted: boolean;
    };

type AgentSessionStatus = 'idle' | 'running';

export type AgentSessionSummary = {
  id: string;
  provider: AgentProviderId;
  // The signed-in person a hosted workspace's session belongs to; absent on a local dev server.
  member?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: AgentSessionStatus;
  slideId: string | null;
};

export type AgentSession = AgentSessionSummary & {
  providerSessionId: string | null;
  providerCheckpoint?: string | null;
  // Set once the oldest items were dropped to stay under the item cap.
  trimmed?: boolean;
  items: AgentItem[];
};

export type AgentTurnContext = {
  slideId?: string;
  slideTitle?: string;
  pageNumber?: number;
  totalPages?: number;
  pendingComments?: number;
  selection?: { line: number; column: number; tagName: string; text: string } | null;
  newDeck?: boolean;
};

export type RespondPayload =
  | { answers: Record<string, string> }
  | { allow: boolean }
  | { cancel: true };

// What a hosted workspace forwards with each request for its signed-in person: who they are, the
// app id, and a short-lived grant the registry exchanges at `chatUrl` for a ticket into one of their
// own agent chat sessions.
export type HostedAgentAccess = { member: string; app: string; grant: string; chatUrl: string };

export const AGENT_EVENT = 'open-slide:agent';

// `rev` numbers store events; a snapshot carries the rev it was taken at, so a
// client can tell which events it already includes.
export type AgentStreamEvent = (
  | { type: 'session'; session: AgentSessionSummary }
  | { type: 'session-removed'; sessionId: string }
  | { type: 'item'; sessionId: string; item: AgentItem }
  | { type: 'delta'; sessionId: string; itemId: string; text: string }
  | { type: 'truncate'; sessionId: string; itemId: string }
  | { type: 'slide-renamed'; from: string; to: string }
) & { rev?: number };

export type AgentSnapshot<T> = T & { rev: number };

export function sessionSummary(session: AgentSession): AgentSessionSummary {
  const {
    providerSessionId: _p,
    providerCheckpoint: _c,
    trimmed: _t,
    items: _i,
    ...summary
  } = session;
  return summary;
}
