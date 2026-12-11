import { DurableObject } from 'cloudflare:workers';

export class EditorActionRoom extends DurableObject {
  fetch() {
    const [client, peer] = Object.values(new WebSocketPair());
    const clientId = crypto.randomUUID().replaceAll('-', '');
    this.ctx.acceptWebSocket(peer);
    peer.serializeAttachment({ clientId });
    peer.send(JSON.stringify({ clientId }));
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(update) {
    const frame = JSON.stringify({ update });
    let delivered = 0;
    let skipped = 0;
    for (const peer of this.ctx.getWebSockets()) {
      if (peer.readyState !== WebSocket.OPEN) continue;
      if (
        peer.deserializeAttachment()?.clientId === update.editorClientId &&
        update.editorClientId
      ) {
        skipped++;
        continue;
      }
      peer.send(frame);
      delivered++;
    }
    return { delivered, skipped };
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const authorized =
      env.RELAY_TOKEN && request.headers.get('Authorization') === `Bearer ${env.RELAY_TOKEN}`;
    const room = env.EDITOR_ACTION_ROOMS.getByName('local-slide-preview');
    if (pathname === '/__editor-actions-socket' && request.headers.get('Upgrade') === 'websocket') {
      if (!authorized) return new Response(null, { status: 403 });
      return room.fetch(request);
    }
    if (pathname === '/broadcast' && request.method === 'POST' && authorized) {
      return Response.json(await room.broadcast(await request.json()));
    }
    return new Response(null, { status: 404 });
  },
};
