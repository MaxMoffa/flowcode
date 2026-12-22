import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { activeLanguages, checkWords, isWrong, loadSpellLanguages, registerLayer, useSpellState } from "./spellcheck";
import { proseWords } from "./words";
import "./spellcheck.css";

const CHECK_DELAY_MS = 250;
/** A pasted log is not worth checking. */
const MAX_TEXT = 20_000;

/** What decides where each letter falls: the layer copies it from the field. */
const COPIED = [
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "fontVariant", "fontFeatureSettings", "fontKerning",
  "lineHeight", "letterSpacing", "wordSpacing", "textAlign", "textIndent", "textTransform", "tabSize", "direction",
  "whiteSpace", "overflowWrap", "wordBreak",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
] as const;

/** The red underlines of a textarea: the same text, invisible, laid exactly over it.
 * Render it right after the field, inside a positioned parent. */
export const SpellLayer = memo(function SpellLayer({ fieldRef, text }: { fieldRef: RefObject<HTMLTextAreaElement | null>; text: string }) {
  const state = useSpellState();
  const layerRef = useRef<HTMLDivElement>(null);
  /** Where the caret was after the last keystroke: the word ending there is still being typed. */
  const [typingEnd, setTypingEnd] = useState<number | null>(null);

  const active = state.enabled && activeLanguages(state).length > 0;
  /** No checker of the system's: better the webview's own than none. */
  const native = state.enabled && state.available?.length === 0;

  useEffect(loadSpellLanguages, []);

  useLayoutEffect(() => {
    if (fieldRef.current) fieldRef.current.spellcheck = native;
  }, [fieldRef, native]);

  useLayoutEffect(() => {
    const field = fieldRef.current;
    setTypingEnd(field && document.activeElement === field ? field.selectionEnd : null);
  }, [fieldRef, text]);

  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    const done = () => setTypingEnd(null);
    const onSelection = () => setTypingEnd((end) => (end !== null && field.selectionEnd !== end ? null : end));
    document.addEventListener("selectionchange", onSelection);
    field.addEventListener("blur", done);
    field.addEventListener("pointerdown", done);
    return () => {
      document.removeEventListener("selectionchange", onSelection);
      field.removeEventListener("blur", done);
      field.removeEventListener("pointerdown", done);
    };
  }, [fieldRef]);

  const words = useMemo(() => (active && text.length <= MAX_TEXT ? proseWords(text) : []), [active, text]);

  // `version` too: a change of language drops every verdict.
  useEffect(() => {
    if (words.length === 0) return;
    const timer = setTimeout(() => void checkWords(words), CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [words, state.version]);

  const wrong = useMemo(() => words.filter((w) => w.end !== typingEnd && isWrong(w.word)), [words, typingEnd, state.version]);
  const shown = wrong.length > 0;

  useLayoutEffect(() => {
    const field = fieldRef.current;
    const layer = layerRef.current;
    if (!shown || !field || !layer) return;
    const scroll = () => {
      layer.scrollTop = field.scrollTop;
    };
    const place = () => {
      const from = getComputedStyle(field);
      for (const p of COPIED) layer.style[p] = from[p];
      layer.style.left = `${field.offsetLeft + field.clientLeft}px`;
      layer.style.top = `${field.offsetTop + field.clientTop}px`;
      // Without the scrollbar, which narrows the field's lines.
      layer.style.width = `${field.clientWidth}px`;
      layer.style.height = `${field.clientHeight}px`;
      scroll();
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(field);
    field.addEventListener("scroll", scroll);
    return () => {
      resize.disconnect();
      field.removeEventListener("scroll", scroll);
    };
  }, [fieldRef, shown, text]);

  useEffect(() => {
    const field = fieldRef.current;
    if (!shown || !field) return;
    return registerLayer(field, (x, y) => {
      const marks = layerRef.current?.querySelectorAll("span") ?? [];
      const at = Array.from(marks).findIndex((mark) =>
        Array.from(mark.getClientRects()).some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom),
      );
      return wrong[at] ?? null;
    });
  }, [fieldRef, shown, wrong]);

  if (!shown) return null;

  const parts: ReactNode[] = [];
  let from = 0;
  for (const w of wrong) {
    parts.push(text.slice(from, w.start), <span key={w.start}>{text.slice(w.start, w.end)}</span>);
    from = w.end;
  }
  // The zero-width space gives a trailing newline its line, as in the field.
  parts.push(text.slice(from) + "\u200b");
  return (
    <div className="spell-layer" ref={layerRef} aria-hidden="true">
      {parts}
    </div>
  );
});
