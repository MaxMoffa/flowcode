import type { ContextMenuItem } from "../context-menu/ContextMenuContext";
import { addToDictionary, suggestionsFor, type Misspelling } from "./spellcheck";

/** A checker slower than this opens the menu without corrections. */
const SUGGEST_TIMEOUT_MS = 600;

function replace({ field, word, start, end }: Misspelling, correction: string) {
  // The text may have changed under the open menu.
  if (field.value.slice(start, end).replace(/’/g, "'") !== word) return;
  field.focus();
  field.setSelectionRange(start, end);
  // Not `value =`: this keeps undo working and React informed.
  document.execCommand("insertText", false, correction);
}

/** The rows on top of the clipboard ones for a right-click on a misspelled word. */
export async function spellMenuItems(at: Misspelling, t: (key: "spellcheck.none" | "spellcheck.add") => string): Promise<ContextMenuItem[]> {
  const timeout = new Promise<string[]>((resolve) => setTimeout(() => resolve([]), SUGGEST_TIMEOUT_MS));
  const corrections = await Promise.race([suggestionsFor(at.word).catch(() => []), timeout]);
  return [
    ...(corrections.length > 0
      ? corrections.map((c): ContextMenuItem => ({ label: c, onSelect: () => replace(at, c) }))
      : [{ label: t("spellcheck.none"), disabled: true }]),
    { label: "spell-add-separator", separator: true },
    { label: t("spellcheck.add"), onSelect: () => void addToDictionary(at.word).catch(() => {}) },
  ];
}
