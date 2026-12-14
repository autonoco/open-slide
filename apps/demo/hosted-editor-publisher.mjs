import { createHash } from 'node:crypto';

async function upload(asset, bytes) {
  const result = await fetch(`http://workspace.internal${asset}`, {
    method: 'PUT',
    body: bytes,
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (result.status !== 204) {
    throw new Error(`Editor bundle upload returned HTTP ${result.status}`);
  }
}

export function editorPublisher(send = upload) {
  // Vite builds before the host finishes provisioning. The port probe isn't an editor visit.
  let opened = false;
  let current;
  function publish(entry) {
    entry.sent ??= send(entry.asset, entry.bytes);
    return entry.sent;
  }
  return {
    async open() {
      opened = true;
      if (current) await publish(current);
    },
    async stage(code) {
      const bytes = Buffer.from(code);
      const digest = createHash('sha256').update(bytes).digest();
      const asset = `/assets/qa-editor-${digest.toString('hex')}.js`;
      if (current?.asset !== asset) current = { asset, bytes };
      if (opened) await publish(current);
      return `integrity="sha256-${digest.toString('base64')}" src="${asset}"`;
    },
  };
}
