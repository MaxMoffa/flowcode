import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { elapsed } from "../../shared/BackgroundTerminalsCard";
import { WaitsCard, WaitsSummary } from "../../shared/WaitsCard";
import type { BackgroundTerminal } from "../../src/chat/backgroundTerminals";
import type { Wait } from "../../src/chat/chatModel";
import type { WaitTranslate } from "../../src/chat/waitView";
import { subagentInfo, type SubagentItem } from "../../src/chat/chatTimeline";
import { AdaptiveSheet } from "./AdaptiveSheet";
import { useBackHandler, useEscape } from "./back";
import { goToTerminal } from "./ChatTerminals";
import { tapFeedback } from "./haptics";
import { t, type Key } from "./i18n";
import { CloseIcon } from "./icons";
import { tailLines } from "./terminalOutput";

/** Lines of output a terminal card shows. */
const CARD_LINES = 3;
/** Ended terminals listed under the running ones. */
const RECENT_MAX = 5;

const cap = <S extends string>(s: S) => (s[0].toUpperCase() + s.slice(1)) as Capitalize<S>;
const waitText: WaitTranslate = (key, params) => {
  const id: Key = `chatWait${cap(key)}`;
  return t(id, params);
};

/** The clock of the open drawers: elapsed times tick once a second while one shows. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [active]);
  return now;
}

/** One pill of the activity row: a pulsing dot, the count and what it counts. */
function Pill({ kind, count, label, aria, open, onClick }: { kind: "term" | "sub"; count: number; label: string; aria: string; open: boolean; onClick: () => void }) {
  return (
    <button type="button" className={`chat-act-pill is-${kind}` + (open ? " is-open" : "")} aria-haspopup="dialog" aria-expanded={open} aria-label={aria} onClick={onClick}>
      <span className="chat-subtray-dot" aria-hidden="true" />
      <b>{count}</b>
      {label}
    </button>
  );
}

/** A bottom drawer of the phone's activity: grabber, a title with its count, close, then the cards. Closes on its own once nothing is left to show. */
function Drawer({ open, onClose, title, count, empty, children }: { open: boolean; onClose: () => void; title: string; count: string; empty: boolean; children: ReactNode }) {
  useEscape(open, onClose);
  useBackHandler(open, onClose);
  useEffect(() => {
    if (open && empty) onClose();
  }, [open, empty, onClose]);
  return (
    <AdaptiveSheet open={open} onClose={onClose} variant="drawer" side="right" portal label={title}>
      <div className="tm-grabber" />
      <header className="tm-sheet-head">
        <h2>{title}</h2>
        <span className="chat-act-count">{count}</span>
        <button type="button" className="tm-btn" aria-label={t("closeViewer")} onClick={onClose}>
          <CloseIcon />
        </button>
      </header>
      <div className="chat-act-body">{children}</div>
    </AdaptiveSheet>
  );
}

/** A background terminal as a drawer card: what it is for, the command, how long, and the last lines the agent read (not for ended ones). */
function TermCard({ term, now, onPick }: { term: BackgroundTerminal; now: number; onPick: (term: BackgroundTerminal) => void }) {
  const output = term.running ? tailLines(term.output, CARD_LINES) : "";
  const Tag = term.running ? "button" : "div"; // an ended terminal has no block to jump to: not interactive
  return (
    <Tag {...(term.running ? { type: "button" as const, onClick: () => onPick(term) } : {})} className={"chat-act-card is-term" + (term.running ? "" : " is-ended")}>
      <span className="chat-act-top">
        <span className={"chat-subtray-dot" + (term.running ? "" : " is-ended")} aria-hidden="true" />
        <span className="chat-act-ttl">
          <b>{term.description || term.command}</b>
          {term.description && <code className="mono">{term.command}</code>}
        </span>
        <span className="chat-act-time">{term.running ? elapsed(term.startedAt, now) : t("chatTermEnded")}</span>
      </span>
      {term.running && <pre className={"chat-act-out" + (output ? " mono" : " is-empty")}>{output || t("chatTermNoOutput")}</pre>}
    </Tag>
  );
}

/** Which sides of the pill row have more to scroll to. */
function useRowEdges() {
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  useEffect(() => {
    if (!row) return;
    const measure = () => {
      const left = row.scrollLeft > 1;
      const right = row.scrollLeft + row.clientWidth < row.scrollWidth - 1;
      setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
    };
    measure();
    row.addEventListener("scroll", measure, { passive: true });
    const size = new ResizeObserver(measure);
    size.observe(row);
    // A pill's text changes every second without the row resizing.
    const text = new MutationObserver(measure);
    text.observe(row, { childList: true, characterData: true, subtree: true });
    return () => {
      row.removeEventListener("scroll", measure);
      size.disconnect();
      text.disconnect();
    };
  }, [row]);
  return { setRow, edges };
}

/** The phone's activity row above the composer: running background terminals, subagents and waits as pills; each opens its own drawer. */
export function ChatActivity({ terminals, subs, waits, outputOf, onLink, scrollRef, onOpenSub }: { terminals: ReadonlyMap<string, BackgroundTerminal>; subs: SubagentItem[]; waits: Wait[]; outputOf: (wait: Wait) => string; onLink: (url: string) => void; scrollRef: RefObject<HTMLDivElement | null>; onOpenSub: (id: string) => void }) {
  const [termsOpen, setTermsOpen] = useState(false);
  const [subsOpen, setSubsOpen] = useState(false);
  const all = [...terminals.values()];
  const running = all.filter((term) => term.running);
  const ended = all.filter((term) => !term.running).slice(-RECENT_MAX).reverse();
  const now = useNow(termsOpen || subsOpen);
  const closeTerms = () => setTermsOpen(false);
  const closeSubs = () => setSubsOpen(false);
  const [waitsOpen, setWaitsOpen] = useState(false);
  const closeWaits = () => setWaitsOpen(false);
  const runningWaits = waits.filter((w) => w.state === "running").length;
  const { setRow, edges } = useRowEdges();
  const pickTerm = (term: BackgroundTerminal) => {
    tapFeedback();
    closeTerms();
    goToTerminal(scrollRef.current, term, onOpenSub);
  };
  return (
    <>
      {(running.length > 0 || subs.length > 0 || runningWaits > 0) && (
        <div className={"chat-act-row" + (edges.left ? " has-left" : "") + (edges.right ? " has-right" : "")} ref={setRow}>
          {running.length > 0 && <Pill kind="term" count={running.length} label={t(running.length === 1 ? "chatActTermOne" : "chatActTermMany")} aria={t("chatActTermAria", { n: running.length })} open={termsOpen} onClick={() => setTermsOpen(!termsOpen)} />}
          {subs.length > 0 && <Pill kind="sub" count={subs.length} label={t(subs.length === 1 ? "chatActSubOne" : "chatActSubMany")} aria={t("chatActSubAria", { n: subs.length })} open={subsOpen} onClick={() => setSubsOpen(!subsOpen)} />}
          {runningWaits > 0 && (
            <button type="button" className={"chat-act-pill is-wait" + (waitsOpen ? " is-open" : "")} aria-haspopup="dialog" aria-expanded={waitsOpen} onClick={() => setWaitsOpen(!waitsOpen)}>
              <WaitsSummary waits={waits} outputOf={outputOf} t={waitText} />
            </button>
          )}
        </div>
      )}
      <Drawer open={termsOpen} onClose={closeTerms} title={t("chatActTermTitle")} count={t("chatActTermCount", { n: running.length })} empty={running.length === 0}>
        {running.map((term) => (
          <TermCard key={term.id} term={term} now={now} onPick={pickTerm} />
        ))}
        {ended.length > 0 && <div className="chat-act-sec">{t("chatActTermRecent")}</div>}
        {ended.map((term) => (
          <TermCard key={term.id} term={term} now={now} onPick={pickTerm} />
        ))}
      </Drawer>
      <Drawer open={waitsOpen} onClose={closeWaits} title={t("chatActWaitTitle")} count={t("chatActWaitCount", { n: runningWaits })} empty={runningWaits === 0}>
        <div className="chat-act-waits">
          <WaitsCard
            waits={waits}
            outputOf={outputOf}
            t={waitText}
            onOpenUrl={(url) => {
              closeWaits();
              onLink(url);
            }}
          />
        </div>
      </Drawer>
      <Drawer open={subsOpen} onClose={closeSubs} title={t("chatActSubTitle")} count={t("chatActSubCount", { n: subs.length })} empty={subs.length === 0}>
        {subs.map((item) => {
          const { type, description } = subagentInfo(item.call);
          return (
            <button
              key={item.id}
              type="button"
              className="chat-act-card"
              onClick={() => {
                tapFeedback();
                closeSubs();
                onOpenSub(item.id);
              }}
            >
              <span className="chat-act-top">
                <span className="chat-subtray-dot" aria-hidden="true" />
                <span className="chat-act-ttl">
                  <b>{type ?? t("chatActSubDefault")}</b>
                  <small>{description}</small>
                </span>
                <span className="chat-act-time">{elapsed(item.call.startedAt ?? null, now)}</span>
              </span>
            </button>
          );
        })}
      </Drawer>
    </>
  );
}
