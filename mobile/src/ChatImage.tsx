import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { ChatImageRef } from "../../src/chat/chatTypes";
import { retryChatImage, useChatImage } from "./chatImages";
import { tapFeedback } from "./haptics";
import { t } from "./i18n";
import { ImageViewer, nameOf, type ViewerItem } from "./ImageViewer";

/** The images on screen by their element: the viewer reads them in DOM order. */
const registry = new WeakMap<Element, ViewerItem>();

interface Ctx {
  chatId?: string;
  open: (el: HTMLElement) => void;
}
const ChatImagesContext = createContext<Ctx>({ open: () => {} });

/** The host of a web address (the address itself when it doesn't parse). */
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Provides the chat id to the images below and owns the full-screen viewer. `onUse` puts the shown picture in the next message, `onDraw` opens it to be drawn on first. */
export function ChatImagesProvider({ chatId, onUse, onDraw, children }: { chatId: string; onUse?: (file: File) => void; onDraw?: (file: File) => void; children: ReactNode }) {
  const [view, setView] = useState<{ items: ViewerItem[]; index: number; origin: DOMRect; host: Element } | null>(null);
  const open = useCallback((el: HTMLElement) => {
    const root = el.closest(".chat-thread-inner") ?? document;
    const items: ViewerItem[] = [];
    let index = 0;
    for (const e of Array.from(root.querySelectorAll("[data-chat-img]"))) {
      const r = registry.get(e);
      if (!r) continue;
      if (e === el) index = items.length;
      items.push(r);
    }
    if (items.length === 0) return;
    tapFeedback();
    setView({ items, index, origin: el.getBoundingClientRect(), host: el.closest("#root") ?? document.body });
  }, []);
  const value = useMemo(() => ({ chatId, open }), [chatId, open]);
  return (
    <ChatImagesContext.Provider value={value}>
      {children}
      {view && <ImageViewer items={view.items} start={view.index} host={view.host} origin={view.origin} onUse={onUse} onDraw={onDraw} onClose={() => setView(null)} />}
    </ChatImagesContext.Provider>
  );
}

export type ChatImageVariant = "single" | "thumb" | "cell";

/** One image: its picture, a shimmer while it loads, or a "no longer available" tile (a tap asks again). A tap on a picture opens the viewer. `more` is the "+N" laid over a grid's last cell. */
export function ChatImageView({ image, chatId, variant, caption, more }: { image: ChatImageRef; chatId?: string; variant: ChatImageVariant; caption?: string; more?: number }) {
  const ctx = useContext(ChatImagesContext);
  const id = chatId ?? ctx.chatId;
  const { src, state } = useChatImage(image, id);
  const register = useCallback(
    (el: HTMLElement | null) => {
      if (el) registry.set(el, { image, chatId: id });
    },
    [image, id],
  );
  const cls = "chat-img" + (variant === "single" ? " is-single" : variant === "cell" ? " is-cell" : " is-thumb");
  if (state === "blocked") {
    return (
      <span className={cls + " is-missing"}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <circle cx="9" cy="10" r="1.6" />
          <path d="m21 16-5-5-8 8" />
        </svg>
        <span className="chat-img-missing-text">
          <span>{hostOf(image.url ?? "")}</span>
          <span className="chat-img-missing-sub">{t("chatImgBlocked")}</span>
          <span className="chat-img-missing-sub">{t("chatImgBlockedHint")}</span>
        </span>
      </span>
    );
  }
  if (state === "missing") {
    return (
      <button type="button" className={cls + " is-missing"} ref={register} data-chat-img="" onClick={() => retryChatImage(image, id)}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <circle cx="9" cy="10" r="1.6" />
          <path d="m21 16-5-5-8 8" />
        </svg>
        <span className="chat-img-missing-text">
          <span>{nameOf(image)}</span>
          <span className="chat-img-missing-sub">{t("chatImgMissing")}</span>
        </span>
      </button>
    );
  }
  if (state === "loading" || !src) return <span className={cls + " is-loading"} ref={register} data-chat-img="" aria-hidden="true" />;
  return (
    <>
      <button type="button" className={cls} ref={register} data-chat-img="" aria-label={caption || nameOf(image)} onClick={(e) => ctx.open(e.currentTarget)}>
        <img src={src} alt={caption ?? ""} draggable={false} />
        {more !== undefined && more > 0 && <span className="chat-img-more">+{more}</span>}
      </button>
      {caption && <span className="chat-img-cap">{caption}</span>}
    </>
  );
}

/** Registers an image that has no cell of its own (past the grid's visible ones) so the viewer still reaches it. */
function HiddenImage({ image, chatId }: { image: ChatImageRef; chatId?: string }) {
  const ctx = useContext(ChatImagesContext);
  return <span hidden data-chat-img="" ref={(el) => void (el && registry.set(el, { image, chatId: chatId ?? ctx.chatId }))} />;
}

/** Cells of a phone's grid. */
const GRID_SHOWN = 3;

/** A reply's or tool's images: one alone at its ratio, several as a grid of three squares with "+N" on the last. */
export function ChatImages({ images, chatId }: { images: ChatImageRef[]; chatId?: string }) {
  if (images.length === 0) return null;
  if (images.length === 1) return <ChatImageView image={images[0]} chatId={chatId} variant="single" />;
  const extra = images.length - GRID_SHOWN;
  return (
    <div className="chat-img-grid">
      {images.slice(0, GRID_SHOWN).map((image, i) => (
        <ChatImageView key={i} image={image} chatId={chatId} variant="cell" more={i === GRID_SHOWN - 1 ? extra : undefined} />
      ))}
      {images.slice(GRID_SHOWN).map((image, i) => (
        <HiddenImage key={i} image={image} chatId={chatId} />
      ))}
    </div>
  );
}

/** The thumbnails of what the user attached, above their bubble. */
export function ChatUserImages({ images, chatId }: { images: ChatImageRef[]; chatId?: string }) {
  return (
    <div className="chat-user-images">
      {images.map((image, i) => (
        <ChatImageView key={i} image={image} chatId={chatId} variant="thumb" />
      ))}
    </div>
  );
}
