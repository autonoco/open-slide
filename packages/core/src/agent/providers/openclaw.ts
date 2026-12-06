import { randomUUID } from 'node:crypto';
import { extractQuestionBlock, TEXT_QUESTIONS_INSTRUCTION } from '../prompt.ts';
import { type AgentProvider, clipDetail, type ProviderRunOptions } from '../provider.ts';
import type { HostedAgentAccess } from '../types.ts';

// The published OpenClaw client, used as shipped: it runs the Gateway handshake, request
// correlation, tick watch and run reduction. The box's chat bridge filters what it may do.
const GATEWAY_CLIENT_PACKAGE = '@openclaw/gateway-client';

type GatewayClientModule = typeof import('@openclaw/gateway-client');
type GatewayClientInstance = InstanceType<GatewayClientModule['GatewayClient']>;
type GatewayEvent = { event: string; payload?: unknown };
type Projection = ReturnType<GatewayClientModule['createSessionProjection']>;

// One of the member's own numbered chat sessions: the only keys an app ticket may open.
export function openclawSessionKey(member: string): string {
  return `desk-chat:${member}:${randomUUID()}`;
}

export function hostedAppInstructions(app: string): string {
  return [
    `This conversation is the agent panel of the hosted app "${app}" (open-slide), opened by the person you work for.`,
    'The project files are not on your machine. Follow the autono-slides skill: it bundles the project skills named below under open-slide/ and says how to read and write files through the hosted app with the autono-hosted-apps client:',
    `read a file with \`--app ${app} --path '/__host/files?path=slides/<id>/index.tsx'\`, and save it back with the same path plus \`--method PUT --file <local file>\`.`,
    'Every saved file reloads in their open editor, so a small change to the page they are on is one read and one write, with no browser check, task list or memory note.',
    'Paths below are relative to the project root.',
  ].join(' ');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function messageText(message: unknown): string {
  if (!isRecord(message)) return '';
  if (typeof message.text === 'string') return message.text;
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string'
        ? [block.text]
        : [],
    )
    .join('');
}

function errorMessage(body: unknown, status: number): string {
  const error = isRecord(body) ? body.error : undefined;
  const detail = isRecord(error)
    ? [error.code, error.message].filter((part) => typeof part === 'string').join(': ')
    : typeof error === 'string'
      ? error
      : '';
  return `The agent chat refused this workspace (${status}${detail ? `, ${detail}` : ''}).`;
}

async function openTicket(
  access: HostedAgentAccess,
  sessionKey: string,
  signal: AbortSignal,
): Promise<string> {
  const res = await fetch(access.chatUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant: access.grant, session_key: sessionKey }),
    signal,
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok || !isRecord(body) || typeof body.socket_url !== 'string') {
    throw new Error(errorMessage(body, res.status));
  }
  return body.socket_url;
}

export type AgentIdentity = { name: string | null; avatar: string | null };

// OpenClaw's `agent.identity.get` answers a non-Control-UI client with the assistant's name and its
// avatar as an https URL or, for a file in its workspace, a data URL. Anything else is not shown.
export function agentIdentityFrom(result: unknown): AgentIdentity {
  if (!isRecord(result)) return { name: null, avatar: null };
  const name = typeof result.name === 'string' && result.name.trim() ? result.name.trim() : null;
  const avatar =
    typeof result.avatar === 'string' &&
    (/^data:image\/(png|jpeg|gif|webp);base64,/.test(result.avatar) ||
      result.avatar.startsWith('https://'))
      ? result.avatar
      : null;
  return { name, avatar };
}

// The person's own agent, as it presents itself: one Gateway request on a fresh ticket, through the
// box's chat bridge, which pins it to the ticket's session and so to that session's agent.
export async function fetchAgentIdentity(
  access: HostedAgentAccess,
  signal: AbortSignal,
): Promise<AgentIdentity> {
  const sessionKey = openclawSessionKey(access.member);
  const socketUrl = await openTicket(access, sessionKey, signal);
  const mod = (await import(GATEWAY_CLIENT_PACKAGE)) as GatewayClientModule;
  return new Promise<AgentIdentity>((resolve, reject) => {
    let settled = false;
    let client: GatewayClientInstance | null = null;
    const settle = (error: Error | null, identity?: AgentIdentity) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      // A ticket is single-use: the client must not reconnect with it.
      client?.stop();
      if (error) reject(error);
      else resolve(identity as AgentIdentity);
    };
    const onAbort = () => settle(new Error('The agent identity request was cancelled.'));
    signal.addEventListener('abort', onAbort, { once: true });
    client = new mod.GatewayClient({
      url: socketUrl,
      clientName: 'gateway-client',
      clientDisplayName: 'open-slide',
      mode: 'backend',
      role: 'operator',
      deviceIdentity: null,
      onHelloOk: () => {
        client
          ?.request('agent.identity.get', { sessionKey })
          .then((result) => settle(null, agentIdentityFrom(result)))
          .catch((err: unknown) => settle(err instanceof Error ? err : new Error(String(err))));
      },
      onConnectError: (err) => settle(err),
      onClose: (code, reason) =>
        settle(new Error(`The agent chat closed (${code}${reason ? `: ${reason}` : ''}).`)),
    });
    if (signal.aborted) return settle(new Error('The agent identity request was cancelled.'));
    client.start();
  });
}

// Reduces one turn's Gateway events into panel events. `chat` frames go through the published
// run reducer; `session.tool` frames become tool rows when the box sends them.
export function createTurnReducer(mod: GatewayClientModule, opts: ProviderRunOptions) {
  let projection: Projection = mod.createSessionProjection();
  let runId: string | null = null;
  const early: GatewayEvent[] = [];
  const shown = new Map<string, string>();
  const tools = new Map<string, boolean>();

  const finishTools = (ok: boolean) => {
    for (const [id, open] of tools) {
      if (open) opts.emit({ type: 'tool-end', id, ok });
      tools.set(id, false);
    }
  };

  const onChat = (payload: Record<string, unknown>): 'done' | null => {
    const transition = mod.reduceSessionProjectionRunEvent(projection, payload);
    if (!transition) return null;
    projection = transition.projection;
    const run = transition.currentRun;
    if (!run) return null;
    const id = `oc-${run.runId}`;
    const text = messageText(run.message);
    const before = shown.get(id);
    if (run.status === 'streaming') {
      if (before === undefined) opts.emit({ type: 'text-start', id });
      // A replaced snapshot can't be streamed as an append; the final text corrects it.
      if (text.startsWith(before ?? '') && text.length > (before ?? '').length) {
        opts.emit({ type: 'text-delta', id, text: text.slice((before ?? '').length) });
        shown.set(id, text);
      } else if (before === undefined) shown.set(id, '');
      return null;
    }
    finishTools(run.status === 'completed' || run.status === 'yielded');
    if (run.status === 'completed' || run.status === 'yielded') {
      const asked = extractQuestionBlock(text);
      opts.emit({ type: 'text-end', id, text: asked ? asked.text : text });
      if (asked) opts.emit({ type: 'questions', questions: asked.questions });
      opts.emit({ type: 'result', durationMs: null, costUsd: null });
      return 'done';
    }
    if (before !== undefined || text) opts.emit({ type: 'text-end', id, text: text || null });
    if (run.status === 'aborted') return 'done';
    opts.emit({ type: 'error', text: run.errorMessage ?? `The agent run ended: ${run.status}` });
    return 'done';
  };

  const onTool = (payload: Record<string, unknown>) => {
    const data = isRecord(payload.data) ? payload.data : payload;
    const callId = [data.toolCallId, data.id, payload.toolCallId].find(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    if (!callId) return;
    const id = `oc-tool-${callId}`;
    const name = typeof data.name === 'string' ? data.name : 'tool';
    if (!tools.has(id)) {
      tools.set(id, true);
      opts.emit({
        type: 'tool-start',
        id,
        name,
        title: name,
        detail: clipDetail(data.args ?? data.input),
      });
    }
    const failed = data.error !== undefined || data.errorText !== undefined;
    if (tools.get(id) && (failed || data.phase === 'result' || data.result !== undefined)) {
      tools.set(id, false);
      opts.emit({ type: 'tool-end', id, ok: !failed });
    }
  };

  const apply = (evt: GatewayEvent): 'done' | null => {
    if (!isRecord(evt.payload)) return null;
    const eventRun = typeof evt.payload.runId === 'string' ? evt.payload.runId : null;
    if (eventRun !== null && eventRun !== runId) return null;
    if (evt.event === 'chat') return onChat(evt.payload);
    if (evt.event === 'session.tool') onTool(evt.payload);
    return null;
  };

  return {
    // Frames can arrive before `chat.send` answers with the run id; they wait for it.
    event(evt: GatewayEvent): 'done' | null {
      if (runId === null) {
        early.push(evt);
        return null;
      }
      return apply(evt);
    },
    started(id: string): 'done' | null {
      runId = id;
      for (const evt of early.splice(0)) if (apply(evt) === 'done') return 'done';
      return null;
    },
    get runId() {
      return runId;
    },
  };
}

function runTurn(
  mod: GatewayClientModule,
  socketUrl: string,
  sessionKey: string,
  message: string,
  opts: ProviderRunOptions,
  onAccepted: () => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const turn = createTurnReducer(mod, opts);
    let settled = false;
    let client: GatewayClientInstance | null = null;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener('abort', onAbort);
      // A ticket is single-use: the client must not reconnect with it.
      client?.stop();
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => {
      if (!client) return settle();
      // Before `chat.send` answers there is no run id yet; a session-wide abort stops
      // whatever this session has queued or running.
      const runId = turn.runId;
      client
        .request('chat.abort', runId === null ? { sessionKey } : { sessionKey, runId })
        .catch((err: unknown) => console.error('[open-slide] OpenClaw chat.abort failed:', err))
        .finally(() => settle());
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });

    client = new mod.GatewayClient({
      url: socketUrl,
      clientName: 'gateway-client',
      clientDisplayName: 'open-slide',
      mode: 'backend',
      role: 'operator',
      deviceIdentity: null,
      onEvent: (evt) => {
        if (turn.event(evt as GatewayEvent) === 'done') settle();
      },
      onHelloOk: () => {
        // Stop during the handshake already queued a chat.abort; the message must not follow it.
        if (settled || opts.signal.aborted) return;
        client
          ?.request('chat.send', { sessionKey, message, idempotencyKey: randomUUID() })
          .then((result) => {
            const runId =
              isRecord(result) && typeof result.runId === 'string' ? result.runId : null;
            if (runId === null) throw new Error('The agent accepted the message without a run id.');
            onAccepted();
            if (turn.started(runId) === 'done') settle();
          })
          .catch((err: unknown) => settle(err instanceof Error ? err : new Error(String(err))));
      },
      onConnectError: (err) => settle(err),
      onClose: (code, reason) => {
        if (!settled)
          settle(new Error(`The agent chat closed (${code}${reason ? `: ${reason}` : ''}).`));
      },
    });
    if (opts.signal.aborted) return settle();
    client.start();
  });
}

export function createOpenClawProvider(): AgentProvider {
  return {
    id: 'openclaw',
    name: 'OpenClaw',
    sdkPackage: GATEWAY_CLIENT_PACKAGE,
    cliCommand: '',
    askInstruction: TEXT_QUESTIONS_INSTRUCTION,
    canRewind: false,
    builtIn: true,
    async models() {
      return [];
    },
    async run(opts) {
      const access = opts.hosted;
      if (!access) throw new Error('The workspace agent is only available in a hosted workspace.');
      const sessionKey = opts.resume ?? openclawSessionKey(access.member);
      const socketUrl = await openTicket(access, sessionKey, opts.signal);
      const mod = (await import(GATEWAY_CLIENT_PACKAGE)) as GatewayClientModule;
      const message = opts.resume
        ? opts.prompt
        : `${hostedAppInstructions(access.app)}\n\n${opts.systemPromptAppend}\n\n${opts.prompt}`;
      // The key is kept only once the agent has the first message: a kept key means its
      // instructions were delivered, so a resend after a failure starts a new session.
      await runTurn(mod, socketUrl, sessionKey, message, opts, () => {
        if (!opts.resume) opts.emit({ type: 'session-id', id: sessionKey });
      });
    },
  };
}
