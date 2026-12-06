import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { Connect, ViteDevServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentProvider } from '../../agent/provider.ts';
import type { AgentSession } from '../../agent/types.ts';
import { registerAgentRoutes } from './agent.ts';
import { makeContext } from './context.ts';

const fixture = vi.hoisted(() => ({
  run: (async () => {}) as AgentProvider['run'],
  identity: vi.fn(
    async (): Promise<{ name: string | null; avatar: string | null }> => ({
      name: null,
      avatar: null,
    }),
  ),
}));

vi.mock('../../agent/providers/openclaw.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/providers/openclaw.ts')>()),
  fetchAgentIdentity: fixture.identity,
}));

vi.mock('../../agent/providers/index.ts', () => {
  const provider: AgentProvider = {
    id: 'claude',
    name: 'Fake',
    sdkPackage: 'fake',
    cliCommand: 'fake',
    askInstruction: '',
    canRewind: false,
    models: async () => [],
    run: (opts) => fixture.run(opts),
  };
  return {
    createProviders: (hosted?: boolean) =>
      hosted
        ? { openclaw: { ...provider, id: 'openclaw', builtIn: true } }
        : { claude: provider, codex: provider },
  };
});

type Handler = (req: Connect.IncomingMessage, res: ServerResponse, next: () => void) => unknown;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'open-slide-agent-'));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function setup() {
  let handler: Handler | undefined;
  const server = {
    middlewares: {
      use: (_route: string, h: Handler) => {
        handler = h;
      },
    },
    ws: { on: () => {} },
  } as unknown as ViteDevServer;
  const close = registerAgentRoutes(
    server,
    makeContext({ userCwd: dir, coreVersion: '0.0.0', agentEnabled: true }),
  );

  // The body is sent by `end`, so a test can hold a request open mid-upload.
  const request = (
    method: string,
    url: string,
    from: { headers?: Record<string, string>; remoteAddress?: string } = {},
  ) => {
    const req = Object.assign(new PassThrough(), {
      method,
      url,
      headers: { 'content-type': 'application/json', ...from.headers },
      socket: { remoteAddress: from.remoteAddress ?? '127.0.0.1' },
    });
    const response = {
      status: 0,
      body: {} as Record<string, unknown>,
      headers: {} as Record<string, string>,
      bytes: Buffer.alloc(0) as Buffer,
    };
    const res = {
      setHeader: (name: string, value: string) => {
        response.headers[name] = value;
      },
      end: (raw: string | Buffer) => {
        response.status = res.statusCode;
        if (typeof raw === 'string') response.body = JSON.parse(raw);
        else response.bytes = raw;
      },
      statusCode: 200,
    };
    const done = Promise.resolve(
      handler?.(
        req as unknown as Connect.IncomingMessage,
        res as unknown as ServerResponse,
        () => {},
      ),
    ).then(() => response);
    return { req, end: (body: unknown) => req.end(JSON.stringify(body)), done };
  };

  const post = (url: string, body: unknown, from?: Parameters<typeof request>[2]) => {
    const sent = request('POST', url, from);
    sent.end(body);
    return sent.done;
  };

  const saved = async (name = 'agent-sessions.json') => {
    const file = path.join(dir, 'node_modules', '.open-slide', name);
    return (JSON.parse(await readFile(file, 'utf8')) as { sessions: AgentSession[] }).sessions;
  };

  const get = (url: string, from?: Parameters<typeof request>[2]) => {
    const sent = request('GET', url, from);
    sent.req.end();
    return sent.done;
  };

  return { close, request, post, get, saved };
}

describe('agent routes on close', () => {
  it('refuses a message whose body arrives after the close began', async () => {
    const run = vi.fn<AgentProvider['run']>(async () => {});
    fixture.run = run;
    const { close, request, post } = setup();
    const session = (await post('/sessions', { provider: 'claude' })).body;

    const message = request('POST', `/sessions/${session.id}/messages`);
    const closing = close();
    message.end({ text: 'go' });

    expect((await message.done).status).toBe(503);
    expect(run).not.toHaveBeenCalled();
    expect((await post('/sessions', { provider: 'claude' })).status).toBe(503);
    await closing;
  });

  // The close lands a different number of microtasks after the body each time,
  // so one of these falls between reading the body and admitting the turn.
  it.each([0, 1, 2, 3])(
    'leaves no turn running when the close begins %i ticks after the body',
    async (ticks) => {
      const signals: AbortSignal[] = [];
      fixture.run = async (opts) => {
        signals.push(opts.signal);
        await new Promise<void>((resolve) =>
          opts.signal.addEventListener('abort', () => resolve()),
        );
      };
      const { close, request, post } = setup();
      const session = (await post('/sessions', { provider: 'claude' })).body;

      const message = request('POST', `/sessions/${session.id}/messages`);
      const closing = new Promise<void>((resolve) => {
        message.req.on('end', () => {
          let left = ticks;
          const step = () => {
            if (left-- > 0) queueMicrotask(step);
            else resolve(close());
          };
          queueMicrotask(step);
        });
      });
      message.end({ text: 'go' });
      const { status } = await message.done;
      await closing;

      expect(signals).toHaveLength(status === 202 ? 1 : 0);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    },
  );

  it('waits for a stopped turn to end before the final save', async () => {
    fixture.run = async (opts) => {
      await new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const { close, post, saved } = setup();
    const session = (await post('/sessions', { provider: 'claude' })).body;
    expect((await post(`/sessions/${session.id}/messages`, { text: 'go' })).status).toBe(202);

    await close();

    const [stored] = await saved();
    expect(stored?.items.at(-1)).toMatchObject({ kind: 'result', aborted: true });
  });

  it('leaves a placeholder deck where its session says it is when the turn outlives the close', async () => {
    let end = () => {};
    fixture.run = () =>
      new Promise<void>((resolve) => {
        end = resolve;
      });
    const deck = path.join(dir, 'slides', 'untitled');
    await mkdir(deck, { recursive: true });
    await writeFile(
      path.join(deck, 'index.tsx'),
      "export const meta = { title: 'Quarterly Review' };\n",
    );
    const { close, post, saved } = setup();
    const session = (await post('/sessions', { provider: 'claude', slideId: 'untitled' })).body;
    await post(`/sessions/${session.id}/messages`, { text: 'go' });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = close();
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    await closing;

    end();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const [stored] = await saved();
    expect(stored?.slideId).toBe('untitled');
    expect(existsSync(deck)).toBe(true);
  });
});

describe('agent routes in a hosted workspace', () => {
  const member = (id: string) => ({
    remoteAddress: '10.0.0.7',
    headers: {
      'x-buttons-member': id,
      'x-buttons-app': 'slides',
      'x-buttons-agent-grant': `grant-${id}`,
      'x-buttons-agent-chat': 'https://api.example.com/v1/agents/sarah-greene/chat/app-ticket',
    },
  });

  it('answers only for a forwarded member, never for loopback', async () => {
    vi.stubEnv('VITE_BUTTONS_HOSTED', 'true');
    const { get, post } = setup();
    expect((await get('/status')).body).toMatchObject({ enabled: false, providers: [] });
    expect((await get('/sessions')).status).toBe(404);
    expect((await post('/sessions', { provider: 'openclaw' })).status).toBe(404);

    const status = await get('/status', member('user_a'));
    expect(status.body.providers).toMatchObject([
      { id: 'openclaw', name: 'sarah-greene', ready: true },
    ]);
  });

  it("names the member's agent as it presents itself and serves its avatar", async () => {
    vi.stubEnv('VITE_BUTTONS_HOSTED', 'true');
    fixture.identity.mockResolvedValueOnce({
      name: 'Sarah Greene',
      avatar: 'data:image/png;base64,iVBORw0K',
    });
    const { get } = setup();
    const status = await get('/status', member('user_a'));
    const [provider] = status.body.providers as { name: string; avatarUrl: string }[];
    expect(provider?.name).toBe('Sarah Greene');
    expect(provider?.avatarUrl).toMatch(/^\/__agent\/avatar\?v=[0-9a-f]{16}$/);
    expect(fixture.identity).toHaveBeenCalledTimes(1);
    expect((fixture.identity.mock.calls[0] as unknown[])[0]).toMatchObject({
      member: 'user_a',
      grant: 'grant-user_a',
    });

    // One lookup serves the status and the avatar until it ages out.
    const avatar = await get('/avatar', member('user_a'));
    expect(avatar.status).toBe(200);
    expect(avatar.headers['content-type']).toBe('image/png');
    expect(avatar.bytes).toEqual(Buffer.from('iVBORw0K', 'base64'));
    expect(fixture.identity).toHaveBeenCalledTimes(1);
    expect((await get('/avatar')).status).toBe(404);
  });

  it('falls back to the agent slug and asks again when the lookup fails', async () => {
    vi.stubEnv('VITE_BUTTONS_HOSTED', 'true');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fixture.identity.mockRejectedValueOnce(new Error('method not allowed'));
    const { get } = setup();
    expect((await get('/status', member('user_a'))).body.providers).toMatchObject([
      { id: 'openclaw', name: 'sarah-greene' },
    ]);
    expect(error).toHaveBeenCalled();
    fixture.identity.mockResolvedValueOnce({ name: 'Sarah Greene', avatar: null });
    const [provider] = (await get('/status', member('user_a'))).body.providers as Record<
      string,
      unknown
    >[];
    expect(provider).toMatchObject({ name: 'Sarah Greene' });
    expect(provider).not.toHaveProperty('avatarUrl');
  });

  it('offers only the workspace agent', async () => {
    vi.stubEnv('VITE_BUTTONS_HOSTED', 'true');
    const { post } = setup();
    expect((await post('/sessions', { provider: 'claude' }, member('user_a'))).status).toBe(400);
    expect((await post('/install', { provider: 'openclaw' }, member('user_a'))).body).toEqual({
      ok: true,
    });
  });

  it("keeps each member's sessions to themselves and runs turns with their access", async () => {
    vi.stubEnv('VITE_BUTTONS_HOSTED', 'true');
    const run = vi.fn<AgentProvider['run']>(async () => {});
    fixture.run = run;
    const { get, post } = setup();
    const session = (await post('/sessions', { provider: 'openclaw' }, member('user_a'))).body;
    expect(session.member).toBe('user_a');

    expect((await get('/sessions', member('user_b'))).body.sessions).toEqual([]);
    expect((await get(`/sessions/${session.id}`, member('user_b'))).status).toBe(404);
    expect(
      (await post(`/sessions/${session.id}/messages`, { text: 'go' }, member('user_b'))).status,
    ).toBe(404);

    expect((await get('/sessions', member('user_a'))).body.sessions).toMatchObject([
      { id: session.id },
    ]);
    expect(
      (await post(`/sessions/${session.id}/messages`, { text: 'go' }, member('user_a'))).status,
    ).toBe(202);
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(run.mock.calls[0]?.[0].hosted).toEqual({
      member: 'user_a',
      app: 'slides',
      grant: 'grant-user_a',
      chatUrl: 'https://api.example.com/v1/agents/sarah-greene/chat/app-ticket',
    });
  });

  it('saves member transcripts apart from the file a local server reads', async () => {
    vi.stubEnv('VITE_BUTTONS_HOSTED', 'true');
    const { close, post, saved } = setup();
    const session = (await post('/sessions', { provider: 'openclaw' }, member('user_a'))).body;
    await close();
    expect(await saved('agent-sessions.hosted.json')).toMatchObject([
      { id: session.id, member: 'user_a' },
    ]);
    await expect(saved()).rejects.toThrow('ENOENT');
  });

  it('keeps the loopback-only rule on a local dev server, whatever the headers say', async () => {
    const { get } = setup();
    expect((await get('/status', member('user_a'))).body).toMatchObject({ enabled: false });
    expect((await get('/status')).body).toMatchObject({ enabled: true });
  });
});
