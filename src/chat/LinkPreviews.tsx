import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { LinkPreview } from "../../shared/remote-types";
import { useI18n } from "../i18n";
import { useOpenLink } from "../terminal/useOpenLink";
import { useTerminalSettings } from "../terminal/TerminalSettingsContext";
import { previewUrls } from "./chatLinks";
import { useNearViewport } from "../../shared/useNearViewport";

/** Cards under one message. */
const PREVIEWS_SHOWN = 3;
/** How long a message's text must stay still before its links are fetched (it is streamed in pieces). */
const SETTLE_MS = 600;

/** What the backend found for a url, once per url for the session (the backend caches too); null if nothing. */
const previews = new Map<string, Promise<LinkPreview | null>>();

function fetchPreview(url: string): Promise<LinkPreview | null> {
  let promise = previews.get(url);
  if (!promise) {
    const own: Promise<LinkPreview | null> = invoke<LinkPreview>("link_preview", { url }).catch(() => null);
    promise = own;
    previews.set(url, promise);
    // A failure is not remembered here: the backend keeps it for a few minutes, then the link is tried again.
    void own.then((p) => { if (p === null && previews.get(url) === own) previews.delete(url); });
    if (previews.size > 120) previews.delete(previews.keys().next().value as string);
  }
  return promise;
}

/** The host of a url without a leading "www.". */
const domainOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** Skeleton, card or nothing for one url; it is fetched as soon as the card mounts. */
function usePreview(url: string): LinkPreview | "loading" | null {
  const [result, setResult] = useState<LinkPreview | "loading" | null>("loading");
  useEffect(() => {
    let live = true;
    setResult("loading");
    void fetchPreview(url).then((p) => live && setResult(p));
    return () => {
      live = false;
    };
  }, [url]);
  return result;
}

function LinkCard({ url }: { url: string }) {
  const { t } = useI18n();
  const open = useOpenLink();
  const preview = usePreview(url);
  if (preview === null) return null;
  if (preview === "loading") {
    return (
      <div className="chat-link-card is-loading" aria-hidden="true">
        <div className="chat-link-body">
          <span className="chat-link-skeleton is-site" />
          <span className="chat-link-skeleton is-title" />
          <span className="chat-link-skeleton" />
        </div>
      </div>
    );
  }
  return (
    <a
      className="chat-link-card"
      href={url}
      aria-label={t("chat.link.preview", { url })}
      onClick={(e) => {
        e.preventDefault();
        open(e, url);
      }}
      onAuxClick={(e) => e.preventDefault()}
    >
      {preview.image && <img className="chat-link-image" src={preview.image} alt="" draggable={false} />}
      <div className="chat-link-body">
        <span className="chat-link-site">
          {preview.favicon && <img src={preview.favicon} alt="" width={14} height={14} draggable={false} />}
          <span>{preview.siteName ?? domainOf(preview.finalUrl)}</span>
        </span>
        {preview.title && <span className="chat-link-title">{preview.title}</span>}
        {preview.description && <span className="chat-link-desc">{preview.description}</span>}
      </div>
    </a>
  );
}

/** Preview cards for the first links of an agent's message, only when the "Link previews" setting is "always" (any other value, including the old "onClick", shows nothing). */
export function LinkPreviews({ text }: { text: string }) {
  const { linkPreviews } = useTerminalSettings();
  const urls = useMemo(() => (linkPreviews === "always" ? previewUrls(text, PREVIEWS_SHOWN) : []), [text, linkPreviews]);
  const key = urls.join("\n");
  // Only links the text has stopped changing under: a url still being typed is not fetched.
  const [settled, setSettled] = useState<string[]>([]);
  // Past messages fetch their cards only once scrolled near.
  const [nearRef, near] = useNearViewport<HTMLDivElement>("600px");
  useEffect(() => {
    if (!near) return;
    const timer = setTimeout(() => setSettled(key ? key.split("\n") : []), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [key, near]);
  const shown = near ? settled.filter((u) => urls.includes(u)) : [];
  if (urls.length === 0) return null;
  if (shown.length === 0) return <div ref={nearRef} aria-hidden="true" />;
  return (
    <div className="chat-link-previews" ref={nearRef}>
      {shown.map((url) => (
        <LinkCard key={url} url={url} />
      ))}
    </div>
  );
}
