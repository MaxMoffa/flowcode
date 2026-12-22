export interface Word {
  /** As the checker wants it: straight apostrophes. */
  word: string;
  start: number;
  end: number;
}

const WORD = /[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*['’]?/gu;
/** Paths, urls, flags, identifiers, commands: not prose, whatever they contain. */
const NOT_PROSE = /[\\/@#_=<>{}[\]|~$%^+\d]|^-|[\p{L}][.:][\p{L}]|\p{Ll}\p{Lu}/u;

const blank = (s: string) => s.replace(/\S/g, " ");

/** The words of `text` worth checking, with their offsets. */
export function proseWords(text: string): Word[] {
  // Same length, so offsets still match the original.
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, blank).replace(/`[^`\n]*`/g, blank);
  const out: Word[] = [];
  for (const chunk of prose.matchAll(/\S+/g)) {
    if (NOT_PROSE.test(chunk[0])) continue;
    for (const m of chunk[0].matchAll(WORD)) {
      const letters = m[0].replace(/['’]/g, "");
      if (letters.length < 2 || letters === letters.toUpperCase()) continue;
      const start = chunk.index + m.index;
      out.push({ word: m[0].replace(/’/g, "'"), start, end: start + m[0].length });
    }
  }
  return out;
}

/** The languages checked until the user picks: for each preferred tag, the same one or one of the same language. */
export function defaultLanguages(available: readonly string[], preferred: readonly string[]): string[] {
  const base = (tag: string) => tag.toLowerCase().split("-")[0];
  const out: string[] = [];
  for (const tag of preferred) {
    if (out.some((l) => base(l) === base(tag))) continue;
    const same = available.filter((l) => base(l) === base(tag));
    const b = base(tag);
    const hit =
      same.find((l) => l.toLowerCase() === tag.toLowerCase()) ??
      same.find((l) => l.toLowerCase() === `${b}-${b}`) ??
      same.find((l) => l === "en-US") ??
      same[0];
    if (hit) out.push(hit);
  }
  return out.length > 0 ? out : available.slice(0, 1);
}
