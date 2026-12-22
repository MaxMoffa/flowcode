// Spell checking of the chat's text fields: which languages, what the system's
// checker (src-tauri/src/spellcheck.rs) said of each word, and the marks on
// screen the context menu asks about. SpellLayer draws them.
import { invoke } from "@tauri-apps/api/core";
import { currentLanguage } from "../i18n";
import { createStore } from "../lib/externalStore";
import { readBool, readJson, writeBool, writeJson } from "../lib/storage";
import { defaultLanguages, type Word } from "./words";

const ENABLED_KEY = "flowcode.spellcheck";
const LANGUAGES_KEY = "flowcode.spellcheck.languages";

interface SpellState {
  enabled: boolean;
  /** What the user picked; null follows the system's languages. */
  chosen: string[] | null;
  /** What the system can check; null until it answered. */
  available: string[] | null;
  /** Grows when verdicts arrive or are dropped. */
  version: number;
}

const isTags = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string");
const readChosen = () => readJson<string[] | null>(LANGUAGES_KEY, (v): v is string[] | null => v === null || isTags(v), null);

const store = createStore<SpellState>({ enabled: readBool(ENABLED_KEY, true), chosen: readChosen(), available: null, version: 0 });
export const useSpellState = store.use;

/** The languages in use: the picked ones still installed, or the defaults. */
export function activeLanguages(state: SpellState = store.get()): string[] {
  const available = state.available ?? [];
  const chosen = state.chosen?.filter((l) => available.includes(l)) ?? [];
  return chosen.length > 0 ? chosen : defaultLanguages(available, [...navigator.languages, currentLanguage()]);
}

/** Word → wrong, in the languages of the moment. */
const verdicts = new Map<string, boolean>();
const asked = new Set<string>();
const MAX_VERDICTS = 20_000;
/** Answers asked before this changed are stale. */
let epoch = 0;

function update(change: Partial<SpellState>) {
  verdicts.clear();
  asked.clear();
  epoch++;
  store.update((s) => ({ ...s, ...change, version: s.version + 1 }));
}

export function setSpellcheckEnabled(enabled: boolean) {
  writeBool(ENABLED_KEY, enabled);
  update({ enabled });
}

export function setSpellcheckLanguages(chosen: string[]) {
  writeJson(LANGUAGES_KEY, chosen);
  update({ chosen });
}

// Changed in another window.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === ENABLED_KEY || e.key === LANGUAGES_KEY || e.key === null) update({ enabled: readBool(ENABLED_KEY, true), chosen: readChosen() });
  });
}

/** Asks the system again: a language may have been installed meanwhile. */
export async function refreshSpellLanguages() {
  const available = await invoke<string[]>("spell_languages").catch(() => [] as string[]);
  if (JSON.stringify(available) !== JSON.stringify(store.get().available)) update({ available });
}

let loading: Promise<void> | null = null;
export function loadSpellLanguages() {
  loading ??= refreshSpellLanguages();
}

export const isWrong = (word: string) => verdicts.get(word) === true;

/** Gets the verdict of the words not seen yet; `version` grows when they are in. */
export async function checkWords(words: Word[]) {
  const langs = activeLanguages();
  const fresh = [...new Set(words.map((w) => w.word))].filter((w) => !verdicts.has(w) && !asked.has(w)).slice(0, 4000);
  if (langs.length === 0 || fresh.length === 0) return;
  const at = epoch;
  fresh.forEach((w) => asked.add(w));
  const wrong = await invoke<string[]>("spell_check", { words: fresh, langs }).catch(() => null);
  if (at !== epoch) return;
  fresh.forEach((w) => asked.delete(w));
  if (!wrong) return;
  if (verdicts.size > MAX_VERDICTS) verdicts.clear();
  const bad = new Set(wrong);
  fresh.forEach((w) => verdicts.set(w, bad.has(w)));
  store.update((s) => ({ ...s, version: s.version + 1 }));
}

export const suggestionsFor = (word: string) => invoke<string[]>("spell_suggest", { word, langs: activeLanguages() });

export async function addToDictionary(word: string) {
  const [lang] = activeLanguages();
  if (!lang) return;
  await invoke("spell_add", { word, lang });
  update({});
}

export interface Misspelling extends Word {
  field: HTMLTextAreaElement;
}

type HitTest = (x: number, y: number) => Word | null;
const layers = new WeakMap<HTMLTextAreaElement, HitTest>();

export function registerLayer(field: HTMLTextAreaElement, hit: HitTest) {
  layers.set(field, hit);
  return () => {
    if (layers.get(field) === hit) layers.delete(field);
  };
}

/** The underlined word at a point of the window, if `target` is a checked field. */
export function misspellingAt(target: EventTarget | null, x: number, y: number): Misspelling | null {
  if (!(target instanceof HTMLTextAreaElement) || target.disabled || target.readOnly) return null;
  const word = layers.get(target)?.(x, y);
  return word ? { ...word, field: target } : null;
}
