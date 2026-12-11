import {
  EDITOR_ACTION_ACCESS_PATH,
  EDITOR_ACTION_ACK_EVENT,
  EDITOR_ACTION_APPLIED_EVENT,
  EDITOR_ACTION_CLIENT_ATTR,
  EDITOR_ACTION_EVENT,
  EDITOR_ACTION_REVISION_ATTR,
  EDITOR_ACTION_SLIDE_ATTR,
  EDITOR_ACTION_TARGET_ATTR,
  EDITOR_ACTION_VISIBLE_REVISION_ATTR,
  type EditorAction,
  type EditorActions,
} from './editor-action-protocol';

const TARGETS = `[${EDITOR_ACTION_TARGET_ATTR}][${EDITOR_ACTION_REVISION_ATTR}]`;
const REPLAY_LIMIT = 32;
let nativeClientId: string | undefined;

export function editorActionClientId(): string | undefined {
  return typeof document === 'undefined'
    ? undefined
    : (document.documentElement.getAttribute(EDITOR_ACTION_CLIENT_ATTR) ?? undefined);
}

export function acknowledgeEditorActions(
  update: EditorActions | undefined,
  requestClientId: string | undefined,
): void {
  if (update && requestClientId && update.editorClientId === requestClientId) {
    window.dispatchEvent(new CustomEvent(EDITOR_ACTION_ACK_EVENT, { detail: update }));
  }
}

function planAction(element: HTMLElement, action: EditorAction): (() => void) | null {
  if (action.kind === 'set-text') {
    if (element.textContent === action.value) return () => {};
    if (element.textContent !== action.before || element.childElementCount !== 0) return null;
    return () => {
      if (element.firstChild instanceof Text && element.childNodes.length === 1) {
        element.firstChild.data = action.value;
      } else {
        element.textContent = action.value;
      }
    };
  }
  const probe = document.createElement('div').style;
  probe[action.key] = action.before;
  const before = probe[action.key];
  probe[action.key] = '';
  probe[action.key] = action.value;
  const value = probe[action.key];
  if (action.value && !value) return null;
  if (element.style[action.key] === value) return () => {};
  if (element.style[action.key] !== before) return null;
  return () => {
    element.style[action.key] = value;
  };
}

export function installEditorActionReplay(hot: NonNullable<ImportMeta['hot']>) {
  const relayPath = import.meta.env.VITE_OPEN_SLIDE_EDITOR_ACTION_SOCKET;
  const relayUrl = relayPath ? new URL(relayPath, window.location.origin) : null;
  if (relayUrl) relayUrl.protocol = relayUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  let socket: WebSocket | undefined;
  const access = new AbortController();
  const history = new Map<string, EditorActions[]>();
  const receipts = new WeakSet<EditorActions>();
  const applied = new WeakMap<HTMLElement, { compiled: string; visible: string }>();

  function reconcile(elements: Iterable<HTMLElement>, notifyRevision?: string) {
    let matchingTargets = 0;
    for (const element of elements) {
      const target = element.getAttribute(EDITOR_ACTION_TARGET_ATTR);
      const slide = element.getAttribute(EDITOR_ACTION_SLIDE_ATTR);
      const compiled = element.getAttribute(EDITOR_ACTION_REVISION_ATTR);
      if (!target || !slide || !compiled) continue;
      const editing = element.closest('[data-slide-editing]');
      const revisions = history.get(slide);
      if (!revisions) continue;
      const prior = applied.get(element);
      let revision = prior?.compiled === compiled ? prior.visible : compiled;
      // A save can restore identical source bytes, so select the most recent match.
      const start = revisions.map((update) => update.revision).lastIndexOf(revision) + 1;
      for (const update of revisions.slice(start)) {
        if (update.baseRevision !== revision) break;
        const operations = update.actions.filter((action) => action.target === target);
        const ownSave = receipts.has(update);
        if (!ownSave && editing) break;
        const effects = editing ? [] : operations.map((action) => planAction(element, action));
        if (!ownSave && effects.some((effect) => !effect)) break;
        for (const effect of effects) effect?.();
        revision = update.revision;
        if (notifyRevision === update.revision && effects.length) matchingTargets++;
      }
      applied.set(element, { compiled, visible: revision });
      if (revision !== compiled)
        element.setAttribute(EDITOR_ACTION_VISIBLE_REVISION_ATTR, revision);
      else element.removeAttribute(EDITOR_ACTION_VISIBLE_REVISION_ATTR);
    }
    return matchingTargets;
  }

  function remember(update: EditorActions, broadcast: boolean) {
    if (!history.size) {
      observer.observe(document.documentElement, {
        childList: true,
        characterData: true,
        subtree: true,
        attributeFilter: [EDITOR_ACTION_REVISION_ATTR, 'data-slide-editing', 'style'],
      });
    }
    const revisions = history.get(update.slideId) ?? [];
    if (
      update.sequence !== undefined &&
      revisions.some((item) => item.sequence === update.sequence)
    )
      return;
    revisions.push(update);
    revisions.sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    if (revisions.length > REPLAY_LIMIT) revisions.shift();
    history.set(update.slideId, revisions);
    const targets = reconcile(document.querySelectorAll<HTMLElement>(TARGETS), update.revision);
    if (broadcast && targets) {
      window.dispatchEvent(
        new CustomEvent(EDITOR_ACTION_APPLIED_EVENT, { detail: { ...update, targets } }),
      );
    }
  }

  function onActions(update: EditorActions) {
    if (!relayUrl && update.editorClientId && update.editorClientId === nativeClientId) {
      if (update.actions.length === 0) {
        receipts.add(update);
        remember(update, false);
      }
      return;
    }
    remember(update, true);
  }

  function onAcknowledgement(event: Event) {
    const { detail } = event as CustomEvent<EditorActions>;
    if (detail) {
      receipts.add(detail);
      remember(detail, false);
    }
  }

  const observer = new MutationObserver((records) => {
    if (!history.size) return;
    const targets = new Set<HTMLElement>();
    for (const record of records) {
      const element = record.type === 'characterData' ? record.target.parentElement : record.target;
      if (element instanceof HTMLElement && element.matches(TARGETS)) targets.add(element);
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches(TARGETS)) targets.add(node);
        for (const target of node.querySelectorAll<HTMLElement>(TARGETS)) targets.add(target);
      }
    }
    reconcile(targets);
  });
  function connectRelay(url: URL) {
    const connection = new WebSocket(url);
    socket = connection;
    connection.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data) as { clientId: string } | { update: EditorActions };
      if ('clientId' in message)
        document.documentElement.setAttribute(EDITOR_ACTION_CLIENT_ATTR, message.clientId);
      else onActions(message.update);
    });
    connection.addEventListener('close', () =>
      document.documentElement.removeAttribute(EDITOR_ACTION_CLIENT_ATTR),
    );
  }

  if (relayUrl) {
    if (import.meta.env.VITE_OPEN_SLIDE_EDITOR_ACTION_EDITOR_ONLY) {
      void fetch(EDITOR_ACTION_ACCESS_PATH, { cache: 'no-store', signal: access.signal })
        .then((response) => {
          if (response.ok && !access.signal.aborted) connectRelay(relayUrl);
        })
        .catch(() => {});
    } else {
      connectRelay(relayUrl);
    }
  } else {
    nativeClientId ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    document.documentElement.setAttribute(EDITOR_ACTION_CLIENT_ATTR, nativeClientId);
    hot.on(EDITOR_ACTION_EVENT, onActions);
  }
  window.addEventListener(EDITOR_ACTION_ACK_EVENT, onAcknowledgement);
  hot.dispose(() => {
    hot.off(EDITOR_ACTION_EVENT, onActions);
    access.abort();
    socket?.close();
    window.removeEventListener(EDITOR_ACTION_ACK_EVENT, onAcknowledgement);
    observer.disconnect();
  });
}
