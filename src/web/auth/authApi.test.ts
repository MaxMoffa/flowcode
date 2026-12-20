import { describe, expect, it } from "vitest";
import { deriveUsername, initials, USERNAME_RE } from "./authApi";

describe("auth helpers", () => {
  it("derives a username the server accepts", () => {
    expect(deriveUsername("Massimo Rossi")).toBe("massimo-rossi");
    expect(deriveUsername("Élodie")).toBe("elodie");
    expect(deriveUsername("42 Giulia")).toBe("giulia");
    expect(deriveUsername("!")).toBe("");
    for (const d of ["Massimo", "Anna Maria", "x".repeat(60)]) expect(USERNAME_RE.test(deriveUsername(d))).toBe(true);
  });

  it("makes avatar initials", () => {
    expect(initials("Massimo Moffa")).toBe("MM");
    expect(initials("giulia")).toBe("GI");
    expect(initials("  ")).toBe("?");
  });
});
