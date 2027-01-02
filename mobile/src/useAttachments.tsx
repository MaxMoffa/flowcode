import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { ChatAttachmentRef } from "../../shared/remote-types";
import { annotatedNote, type AnnotationMark } from "../../src/chat/annotate/marks";
import { extOf, formatSize, MAX_ATTACHMENTS, MAX_ATTACH_BYTES, uploadAttachment } from "./attachUpload";
import { onChatGone } from "./chatGone";
import { tapFeedback } from "./haptics";
import { t } from "./i18n";
import { CloseIcon, PencilIcon } from "./icons";
import { ImageAnnotator } from "./ImageAnnotator";
import { showToast } from "./remote";

export interface AttachItem {
  key: string;
  name: string;
  mime: string;
  size: number;
  preview?: string;
  status: "uploading" | "done" | "error";
  ref?: ChatAttachmentRef;
  /** What was drawn on the picture, and its copy with the drawing on it: both go out with the message. */
  marks?: AnnotationMark[];
  annotated?: { key: string; preview: string; status: AttachItem["status"]; ref?: ChatAttachmentRef };
}

/** The desktop refuses a message with more files than this; an annotated picture counts twice. */
const MAX_FILES = 16;
const filesOf = (items: AttachItem[]) => items.reduce((n, i) => n + (i.annotated ? 2 : 1), 0);

/** The file as a whole: failed or still going as long as either of its copies is. */
export const statusOf = (i: AttachItem): AttachItem["status"] => {
  const both = [i.status, i.annotated?.status];
  return both.includes("error") ? "error" : both.includes("uploading") ? "uploading" : "done";
};

/** What the message carries: each picture with a drawing is followed by its annotated copy, which says what it is. */
export const outgoingRefs = (items: AttachItem[]): ChatAttachmentRef[] =>
  items.flatMap((i) => (!i.ref ? [] : i.annotated?.ref ? [i.ref, { ...i.annotated.ref, note: annotatedNote(i.ref.name) }] : [i.ref]));

const MAX_PARALLEL = 3;
/** A file above this goes alone among the big ones: each is a base64 JSON body of up to ~21 MB. */
const BIG_BYTES = 4 * 1024 * 1024;
let counter = 0;

interface Entry {
  items: AttachItem[];
  files: Map<string, File>;
  queue: string[];
  running: number;
}

/** Uploads of files above BIG_BYTES in flight, across all chats: it survives an entry being cleared or replaced mid-upload. */
let bigInFlight = 0;

/** The files picked per chat live here, not in the composer: leaving a chat and coming back keeps them (like the draft text), and uploads go on meanwhile. */
const entries = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();
const NONE: AttachItem[] = [];

const notify = (chatId: string) => listeners.get(chatId)?.forEach((l) => l());
const subscribeTo = (chatId: string) => (listener: () => void) => {
  let set = listeners.get(chatId);
  if (!set) listeners.set(chatId, (set = new Set()));
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0 && listeners.get(chatId) === set) listeners.delete(chatId);
  };
};

/** An entry with nothing in it and nothing uploading is not kept. */
function prune(chatId: string, entry: Entry) {
  if (entries.get(chatId) === entry && entry.items.length === 0 && entry.running === 0) entries.delete(chatId);
}

/** `key` is an item's, or its annotated copy's. */
function patch(chatId: string, entry: Entry, key: string, p: Pick<Partial<AttachItem>, "status" | "ref">) {
  if (entries.get(chatId) !== entry) return;
  entry.items = entry.items.map((i) => (i.key === key ? { ...i, ...p } : i.annotated?.key === key ? { ...i, annotated: { ...i.annotated, ...p } } : i));
  notify(chatId);
}

function drain(chatId: string, entry: Entry) {
  while (entry.running < MAX_PARALLEL && entry.queue.length > 0) {
    const file = entry.files.get(entry.queue[0]);
    if (!file) {
      entry.queue.shift();
      continue;
    }
    const big = file.size > BIG_BYTES;
    // The next big file waits for the one in flight (the small ones behind it wait too, in order).
    if (big && bigInFlight > 0) break;
    const key = entry.queue.shift()!;
    entry.running++;
    if (big) bigInFlight++;
    // Started for this chat: the result lands in this chat's entry whatever screen is showing now.
    uploadAttachment(chatId, file)
      .then((ref) => entry.files.has(key) && patch(chatId, entry, key, { status: "done", ref }))
      .catch(() => entry.files.has(key) && patch(chatId, entry, key, { status: "error" }))
      .finally(() => {
        entry.running--;
        if (big) bigInFlight--;
        if (entries.get(chatId) === entry) {
          drain(chatId, entry);
          prune(chatId, entry);
        }
      });
  }
}

function forgetDrawing(entry: Entry, { annotated }: AttachItem) {
  if (!annotated) return;
  entry.files.delete(annotated.key);
  entry.queue = entry.queue.filter((k) => k !== annotated.key);
  URL.revokeObjectURL(annotated.preview);
}

function forget(entry: Entry, item: AttachItem) {
  forgetDrawing(entry, item);
  entry.files.delete(item.key);
  if (item.preview) URL.revokeObjectURL(item.preview);
}

function entryFor(chatId: string): Entry {
  let e = entries.get(chatId);
  if (!e) entries.set(chatId, (e = { items: [], files: new Map(), queue: [], running: 0 }));
  return e;
}

function addFiles(chatId: string, picked: File[]) {
  const before = entries.get(chatId)?.items ?? NONE;
  let room = Math.min(MAX_ATTACHMENTS - before.length, MAX_FILES - filesOf(before));
  const files: [string, File][] = [];
  for (const file of picked) {
    if (file.size > MAX_ATTACH_BYTES) {
      showToast(t("attachTooBig", { name: file.name }));
      continue;
    }
    if (room <= 0) {
      showToast(t("attachTooMany"));
      break;
    }
    room--;
    files.push([`a${++counter}`, file]);
  }
  if (files.length === 0) return;
  const entry = entryFor(chatId);
  const added = files.map(([key, file]): AttachItem => {
    entry.files.set(key, file);
    entry.queue.push(key);
    return { key, name: file.name, mime: file.type, size: file.size, preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined, status: "uploading" };
  });
  entry.items = [...entry.items, ...added];
  notify(chatId);
  drain(chatId, entry);
}

function restoreRefs(chatId: string, refs: ChatAttachmentRef[]) {
  // A message taken back may hold annotated pictures, whose two files come back as two items.
  const room = Math.max(0, MAX_FILES - filesOf(entries.get(chatId)?.items ?? NONE));
  if (refs.length > room) showToast(t("attachTooMany"));
  const added = refs.slice(0, room).map((ref): AttachItem => ({ key: `a${++counter}`, name: ref.name, mime: ref.mime, size: 0, status: "done", ref }));
  if (added.length === 0) return;
  const entry = entryFor(chatId);
  entry.items = [...entry.items, ...added];
  notify(chatId);
}

function removeItem(chatId: string, key: string) {
  const entry = entries.get(chatId);
  if (!entry) return;
  const item = entry.items.find((i) => i.key === key);
  if (item) forget(entry, item);
  entry.queue = entry.queue.filter((k) => k !== key);
  entry.items = entry.items.filter((i) => i.key !== key);
  notify(chatId);
  prune(chatId, entry);
}

function retryItem(chatId: string, key: string) {
  const entry = entries.get(chatId);
  const item = entry?.items.find((i) => i.key === key);
  if (!entry || !item) return;
  for (const part of [item, item.annotated]) {
    if (part?.status !== "error") continue;
    patch(chatId, entry, part.key, { status: "uploading" });
    entry.queue.push(part.key);
  }
  drain(chatId, entry);
}

/** Puts a drawing on a picked picture, in place of the one it had; `drawn` is the picture with it, null to take the drawing away. */
function annotateItem(chatId: string, key: string, marks: AnnotationMark[], drawn: File | null) {
  const entry = entries.get(chatId);
  const item = entry?.items.find((i) => i.key === key);
  if (!entry || !item) return;
  if (drawn && !item.annotated && filesOf(entry.items) >= MAX_FILES) {
    showToast(t("annTooMany"));
    return;
  }
  forgetDrawing(entry, item);
  const annotated = drawn ? { key: `a${++counter}`, preview: URL.createObjectURL(drawn), status: "uploading" as const } : undefined;
  if (drawn && annotated) {
    entry.files.set(annotated.key, drawn);
    entry.queue.push(annotated.key);
  }
  entry.items = entry.items.map((i) => (i.key === key ? { ...i, marks: drawn ? marks : undefined, annotated } : i));
  notify(chatId);
  drain(chatId, entry);
}

/** Adds a picture with its drawing already on it (drawn on from the image viewer); whether there was room. */
function addDrawn(chatId: string, file: File, marks: AnnotationMark[], drawn: File | null): boolean {
  const before = entries.get(chatId)?.items.length ?? 0;
  addFiles(chatId, [file]);
  const added = entries.get(chatId)?.items[before];
  if (!added) return false;
  if (drawn) annotateItem(chatId, added.key, marks, drawn);
  return true;
}

/** Drops every item of the chat (after a send, or when the chat is gone). Uploads still running are ignored when they finish. */
function clearChatAttachments(chatId: string) {
  const entry = entries.get(chatId);
  if (!entry) return;
  entry.items.forEach((i) => forget(entry, i));
  entry.files.clear();
  entry.queue = [];
  entry.items = [];
  notify(chatId);
  prune(chatId, entry);
  // Still uploading: leave the entry so its running count stays right, but nothing of it is shown; a later add reuses it.
}

onChatGone((chatId) => {
  const entry = entries.get(chatId);
  if (!entry) return;
  entry.items.forEach((i) => forget(entry, i));
  entry.files.clear();
  entry.queue = [];
  entry.items = [];
  entries.delete(chatId);
  notify(chatId);
});

/** Test hooks: the store without React. */
export const attachStore = { add: addFiles, addDrawn, annotate: annotateItem, file: (chatId: string, key: string) => entries.get(chatId)?.files.get(key), restore: restoreRefs, remove: removeItem, retry: retryItem, clear: clearChatAttachments, items: (chatId: string) => entries.get(chatId)?.items ?? NONE, has: (chatId: string) => entries.has(chatId) };

/** The files picked for the next message, uploading as soon as they are picked (a few at a time). They stay with the chat when the composer unmounts. */
export function useAttachments(chatId: string) {
  const subscribe = useMemo(() => subscribeTo(chatId), [chatId]);
  const items = useSyncExternalStore(subscribe, () => attachStore.items(chatId));

  const add = useCallback((picked: File[]) => addFiles(chatId, picked), [chatId]);
  const restore = useCallback((refs: ChatAttachmentRef[]) => restoreRefs(chatId, refs), [chatId]);
  const remove = useCallback((key: string) => removeItem(chatId, key), [chatId]);
  const retry = useCallback((key: string) => retryItem(chatId, key), [chatId]);
  const clear = useCallback(() => clearChatAttachments(chatId), [chatId]);

  const ready = items.length > 0 && items.every((i) => statusOf(i) === "done");
  const blocked = items.some((i) => statusOf(i) !== "done");
  return { items, add, restore, remove, retry, clear, ready, blocked };
}

/** The strip of picked files at the top of the composer card. A tap on a picture opens it to be drawn on. */
export function AttachStrip({ chatId, items, onRemove, onRetry }: { chatId: string; items: AttachItem[]; onRemove: (key: string) => void; onRetry: (key: string) => void }) {
  const [drawing, setDrawing] = useState<string | null>(null);
  const drawn = items.find((i) => i.key === drawing);
  const file = drawn && attachStore.file(chatId, drawn.key);
  if (items.length === 0) return null;
  return (
    <div className="chat-attach-strip">
      {items.map((i) => {
        const status = statusOf(i);
        const run = status === "error" ? () => onRetry(i.key) : i.preview ? () => { tapFeedback(); setDrawing(i.key); } : undefined;
        const label = status === "error" ? t("attachRetry") : i.preview ? t("annOpen", { name: i.name }) : i.name;
        const cls = "chat-attach-tile" + (i.preview ? " is-img" : " is-file") + (status === "uploading" ? " is-uploading" : "") + (status === "error" ? " is-error" : "");
        return (
          <div key={i.key} className={cls} title={label} {...(run ? { role: "button", tabIndex: 0, "aria-label": label } : {})} onClick={run}>
            {i.preview ? (
              <img src={i.annotated?.preview ?? i.preview} alt="" draggable={false} />
            ) : (
              <>
                <span className="chat-attach-ext">{extOf(i.name)}</span>
                <span className="chat-attach-meta">
                  <b>{i.name}</b>
                  {i.size > 0 && <small>{formatSize(i.size)}</small>}
                </span>
              </>
            )}
            {i.annotated && <span className="chat-attach-pen" aria-hidden="true"><PencilIcon /></span>}
            {status === "uploading" && <span className="chat-spinner chat-attach-spin" aria-hidden="true" />}
            <button
              type="button"
              className="chat-attach-x"
              aria-label={t("attachRemove")}
              onPointerDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                onRemove(i.key);
              }}
            >
              <CloseIcon />
            </button>
          </div>
        );
      })}
      {drawn && file && (
        <ImageAnnotator
          key={drawn.key}
          file={file}
          name={drawn.name}
          marks={drawn.marks}
          onCancel={() => setDrawing(null)}
          onDone={(marks, copy) => {
            attachStore.annotate(chatId, drawn.key, marks, copy);
            setDrawing(null);
          }}
        />
      )}
    </div>
  );
}
