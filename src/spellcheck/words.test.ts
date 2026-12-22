import { describe, expect, it } from "vitest";
import { defaultLanguages, proseWords } from "./words";

const words = (text: string) => proseWords(text).map((w) => w.word);

describe("proseWords", () => {
  it("splits prose, keeping apostrophes", () => {
    expect(words("Ho visto l’errore, un po' (strano)!")).toEqual(["Ho", "visto", "l'errore", "un", "po'", "strano"]);
  });

  it("gives offsets into the original text", () => {
    const text = "vedi `const x` nel dell’erore";
    const last = proseWords(text)[proseWords(text).length - 1];
    expect(text.slice(last.start, last.end)).toBe("dell’erore");
  });

  it("skips what is not prose", () => {
    expect(words("/clear src/App.tsx https://a.it useState my_var --force -m v2 API App.tsx a@b.it @file")).toEqual([]);
    expect(words("prima ```\ncodice qui\n``` dopo ```aperto e basta")).toEqual(["prima", "dopo"]);
  });
});

describe("defaultLanguages", () => {
  it("matches exactly, then by language", () => {
    expect(defaultLanguages(["it-CH", "it-IT", "en-GB", "en-US"], ["it-IT", "it", "en"])).toEqual(["it-IT", "en-US"]);
    expect(defaultLanguages(["it-CH", "it-IT"], ["it"])).toEqual(["it-IT"]);
  });

  it("falls back to what there is", () => {
    expect(defaultLanguages(["de-DE"], ["it"])).toEqual(["de-DE"]);
    expect(defaultLanguages([], ["it"])).toEqual([]);
  });
});
