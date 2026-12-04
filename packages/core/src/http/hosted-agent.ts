import type { Connect } from 'vite';
import type { HostedAgentAccess } from '../agent/types.ts';

// Set in a hosted workspace's runtime: the dev server then answers only for the person the
// workspace forwarded, never for loopback, and drives that person's own OpenClaw agent.
export function isHostedWorkspace(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VITE_BUTTONS_HOSTED === 'true';
}

const MEMBER_RE = /^[A-Za-z0-9_-]{1,128}$/;
const APP_RE = /^[a-z][a-z0-9]{0,63}$/;

function header(req: Pick<Connect.IncomingMessage, 'headers'>, name: string): string | null {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value?.trim() || null;
}

// The registry sets these after stripping every client `x-buttons-*` header, and only for a
// person the Desk verified, so their presence is the hosted request's identity.
export function hostedAgentAccess(
  req: Pick<Connect.IncomingMessage, 'headers'>,
): HostedAgentAccess | null {
  const member = header(req, 'x-buttons-member');
  const app = header(req, 'x-buttons-app');
  const grant = header(req, 'x-buttons-agent-grant');
  const chatUrl = header(req, 'x-buttons-agent-chat');
  if (!member || !MEMBER_RE.test(member) || !app || !APP_RE.test(app) || !grant || !chatUrl) {
    return null;
  }
  try {
    if (new URL(chatUrl).protocol !== 'https:' && !/^http:\/\/localhost(:\d+)?\//.test(chatUrl)) {
      return null;
    }
  } catch {
    return null;
  }
  return { member, app, grant, chatUrl };
}

// The agent's slug, from the chat URL the registry built (`/v1/agents/<slug>/chat/app-ticket`).
export function hostedAgentSlug(access: HostedAgentAccess): string | null {
  const match = /\/v1\/agents\/([^/]+)\/chat\/app-ticket$/.exec(new URL(access.chatUrl).pathname);
  return match ? decodeURIComponent(match[1]) : null;
}
