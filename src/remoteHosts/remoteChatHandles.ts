// The "clear" of each followed remote chat, so a surface outside the chat view (the sidebar) can start a new session in it.
const handles = new Map<string, Set<() => void>>();

const keyOf = (hostId: string, chatId: string) => `${hostId}\u0000${chatId}`;

/** Registers a view's clear for a chat; returns the unregister. */
export function registerRemoteChatClear(hostId: string, chatId: string, clear: () => void): () => void {
  const key = keyOf(hostId, chatId);
  const set = handles.get(key) ?? new Set();
  set.add(clear);
  handles.set(key, set);
  return () => {
    set.delete(clear);
    if (set.size === 0 && handles.get(key) === set) handles.delete(key);
  };
}

/** Runs the most recently registered clear of the chat; false when no view has one. */
export function requestRemoteChatClear(hostId: string, chatId: string): boolean {
  const set = handles.get(keyOf(hostId, chatId));
  if (!set || set.size === 0) return false;
  const last = [...set].pop()!;
  last();
  return true;
}
