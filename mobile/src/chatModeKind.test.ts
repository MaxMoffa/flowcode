import { describe, expect, it } from "vitest";
import { modeKind } from "./chatModeKind";

describe("modeKind", () => {
  it("uses the id first, then the name", () => {
    expect(modeKind({ id: "acceptEdits", name: "x" })).toBe("edit");
    expect(modeKind({ id: "bypassPermissions", name: "x" })).toBe("bolt");
    expect(modeKind({ id: "m1", name: "Read Only" })).toBe("eye");
    expect(modeKind({ id: "m2", name: "Something" })).toBe("generic");
  });
});
