import { describe, expect, it } from "vitest";
import { defaultDestName, formatBytes, moveTargets, progressPercent, validDestName } from "./projectMove";

const host = (id: string, over: Partial<{ hostName: string; status: "online" | "offline" | "connecting"; caps: string[] }> = {}) => ({ id, hostName: id.toUpperCase(), status: "online" as const, caps: ["projectMove"], ...over });

describe("project move helpers", () => {
  it("offers this PC unless it is the source, and only online hosts that can take a project", () => {
    const hosts = [host("a"), host("b", { status: "offline" }), host("c", { caps: ["git"] }), host("d")];
    expect(moveTargets("local", hosts, "Questo PC").map((t) => t.id)).toEqual(["a", "d"]);
    expect(moveTargets("a", hosts, "Questo PC").map((t) => t.id)).toEqual(["local", "d"]);
    expect(moveTargets("a", hosts, "Questo PC")[0].name).toBe("Questo PC");
  });

  it("formats sizes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatBytes(1.5 * 1024 ** 3)).toBe("1.5 GB");
  });

  it("starts from the folder's own name and accepts one plain name", () => {
    expect(defaultDestName("/home/m/progetti/app/")).toBe("app");
    expect(defaultDestName("C:\\work\\site")).toBe("site");
    expect(validDestName("my app")).toBe(true);
    for (const bad of ["", "  ", "..", "a/b", "a\\b", "x.", "tab\tname"]) expect(validDestName(bad)).toBe(false);
  });

  it("measures progress by bytes, else files, and never leaves 0..100", () => {
    expect(progressPercent({ bytes: 50, totalBytes: 200, files: 0, totalFiles: 0 })).toBe(25);
    expect(progressPercent({ bytes: 0, totalBytes: 0, files: 1, totalFiles: 4 })).toBe(25);
    expect(progressPercent({ bytes: 500, totalBytes: 100, files: 0, totalFiles: 0 })).toBe(100);
    expect(progressPercent({ bytes: 0, totalBytes: 0, files: 0, totalFiles: 0 })).toBe(0);
  });
});
