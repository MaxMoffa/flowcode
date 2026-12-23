import { memo, useMemo, type ReactNode } from "react";
import { useLinkMenu, useLinkTitle, useOpenLink } from "../terminal/useOpenLink";
import { markdownImageRef, splitLinks } from "./chatLinks";
import { ChatImageView } from "./ChatImage";
import { MarkdownText, type MarkdownAdapters } from "../../shared/Markdown";
import { useI18n } from "../i18n";
import { ChatTable } from "./ChatTable";
import { pathSegments, wholeCodePath } from "../../shared/pathLinks";
import { ChatPathLink } from "../lib/fileLinks";

type OpenLink = ReturnType<typeof useOpenLink>;

/** A link in the text: opens through the app's own link path (the terminal's, with its "ask first" menu), never by navigating the window. */
function ChatLink({ url, open, children }: { url: string; open: OpenLink; children: ReactNode }) {
  const menu = useLinkMenu();
  const title = useLinkTitle();
  return (
    <a
      className="chat-link"
      href={url}
      title={title(url)}
      onClick={(e) => {
        e.preventDefault();
        open(e, url);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        menu(e, url);
      }}
      onAuxClick={(e) => e.preventDefault()}
    >
      {children}
    </a>
  );
}

/** Text with the file paths in it as path links (each one a link only once the disk says it exists). */
function withPaths(text: string, keyBase: string, bare = false): ReactNode[] {
  return pathSegments(text, { bare }).map((seg) =>
    seg.match ? (
      <ChatPathLink key={`${keyBase}-f${seg.index}`} parsed={seg.match}>
        {seg.text}
      </ChatPathLink>
    ) : (
      seg.text
    ),
  );
}

/** Text with its `[text](url)` and bare http(s) urls as links, `[text](path)` as a file link (the label alone when the target isn't a path), and file paths as path links. `label` renders a link's text (so code and bold inside it stay formatted). */
function withLinks(text: string, keyBase: string, open: OpenLink, label: (text: string, key: string) => ReactNode = (text) => text): ReactNode[] {
  return splitLinks(text).flatMap((part, i) => {
    const key = `${keyBase}-${i}`;
    if (part.url) {
      return (
        <ChatLink key={key} url={part.url} open={open}>
          {label(part.text, key)}
        </ChatLink>
      );
    }
    if (part.path !== undefined) {
      const parsed = wholeCodePath(part.path);
      return parsed ? (
        <ChatPathLink key={key} parsed={parsed}>
          {label(part.text, key)}
        </ChatPathLink>
      ) : (
        label(part.text, key)
      );
    }
    return withPaths(part.text, key);
  });
}

/** An `inline code` span: agents write paths this way, bare file names (`useChat.ts`) included, and urls (`http://localhost:5173/`). */
function codeSpan(code: string, key: string, open: OpenLink): ReactNode {
  const url = code.trim();
  if (/^https?:\/\/[^/?#\s]+\S*$/i.test(url) && url.length <= 2048) {
    return (
      <ChatLink key={key} url={url} open={open}>
        <code>{code}</code>
      </ChatLink>
    );
  }
  const whole = wholeCodePath(code);
  if (whole) {
    return (
      <ChatPathLink key={key} parsed={whole}>
        <code>{code}</code>
      </ChatPathLink>
    );
  }
  return <code key={key}>{withPaths(code, key, true)}</code>;
}

/** Markdown with desktop file links and the terminal's external-link menu. */
export const ChatMarkdown = memo(function ChatMarkdown({ text }: { text: string }) {
  const open = useOpenLink();
  const { t } = useI18n();
  // Stable adapter: completed chunks of a streaming message are not re-rendered.
  const adapter = useMemo<MarkdownAdapters>(
    () => ({
      text: (text, key, label) => withLinks(text, key, open, label),
      code: (code, key) => codeSpan(code, key, open),
      image: (src, alt, key) => {
        const ref = markdownImageRef(src);
        return ref ? <ChatImageView key={key} image={{ ...ref, name: alt || undefined }} variant="single" caption={alt || undefined} /> : <span key={key}>{alt}</span>;
      },
      table: (table, cell, key) => <ChatTable key={key} table={table} cell={cell} />,
      copyLabels: {
        copy: t("chat.code.copy"),
        copied: t("chat.table.copied"),
        title: t("chat.code.copyTitle"),
        code: t("chat.code.showCode"),
        diagram: t("chat.code.showDiagram"),
      },
    }),
    [open, t],
  );
  return (
    <div className="chat-md">
      <MarkdownText text={text} adapter={adapter} />
    </div>
  );
});
