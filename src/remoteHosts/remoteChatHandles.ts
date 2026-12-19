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

/** What a followed chat lets a surface outside its view do, through the very functions of its composer (the queue and
 * its delivery, the model and mode switches) and read (its latest items, for what Flow's agent is told). */
export interface RemoteChatApi {
  send: (text: string) => void;
  setModel?: (modelId: string) => void;
  setMode?: (modeId: string) => void;
  /** The conversation as the view shows it now. */
  items: () => import("../chat/chatModel").ChatItem[];
}

const apis = new Map<string, RemoteChatApi>();
const watchers = new Set<() => void>();

/** Tells the watchers a followed chat appeared, went or changed. */
export function touchRemoteChats() {
  watchers.forEach((w) => w());
}

/** Calls `fn` whenever a followed chat appears, goes or changes; returns the unsubscribe. */
export function watchRemoteChats(fn: () => void): () => void {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

export function registerRemoteChatApi(hostId: string, chatId: string, api: RemoteChatApi): () => void {
  const key = keyOf(hostId, chatId);
  apis.set(key, api);
  touchRemoteChats();
  return () => {
    if (apis.get(key) === api) apis.delete(key);
    touchRemoteChats();
  };
}

export const remoteChatApi = (hostId: string, chatId: string): RemoteChatApi | undefined => apis.get(keyOf(hostId, chatId));
