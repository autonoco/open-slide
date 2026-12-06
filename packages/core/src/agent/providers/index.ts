import type { AgentProvider } from '../provider.ts';
import type { AgentProviderId } from '../types.ts';
import { createClaudeProvider } from './claude.ts';
import { createCodexProvider } from './codex.ts';
import { createOpenClawProvider } from './openclaw.ts';

// A hosted workspace drives only its own OpenClaw agent: Claude Code and Codex would run commands
// inside the app's container. A local dev server offers those two and no OpenClaw grant exists.
export function createProviders(hosted = false): Partial<Record<AgentProviderId, AgentProvider>> {
  if (hosted) return { openclaw: createOpenClawProvider() };
  return { claude: createClaudeProvider(), codex: createCodexProvider() };
}
