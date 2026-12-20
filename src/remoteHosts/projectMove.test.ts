import { describe, expect, it } from "vitest";
import { defaultDestName, formatBytes, isInsideFolder, moveBlocker, moveTargets, progressPercent, tabsInFolder, validDestName } from "./projectMove";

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

describe("what stops a move", () => {
  it("finds the tabs working in the folder, either path form, and not a sibling", () => {
    expect(isInsideFolder("/home/m/app", "/home/m/app/")).toBe(true);
    expect(isInsideFolder("/home/m/app/src", "/home/m/app")).toBe(true);
    expect(isInsideFolder("/home/m/app2", "/home/m/app")).toBe(false);
    expect(isInsideFolder("C:\\Work\\App\\src", "c:/work/app")).toBe(true);
    expect(isInsideFolder("C:\\Work\\Apple", "c:/work/app")).toBe(false);
    const tabs = [{ label: "a", cwd: "/p/x" }, { label: "b", cwd: "/p/x/sub" }, { label: "c", cwd: "/p/y" }, { label: "d", cwd: "" }];
    expect(tabsInFolder(tabs, "/p/x").map((t) => t.label)).toEqual(["a", "b"]);
  });

  it("offers Move only when the computer can, nothing is open and every file is copied", () => {
    const ok = { sourceCan: true, openTabs: 0, symlinkIssues: 0, nameIssues: 0 };
    expect(moveBlocker(ok)).toBeNull();
    expect(moveBlocker({ ...ok, sourceCan: false })).toBe("unsupported");
    expect(moveBlocker({ ...ok, openTabs: 2 })).toBe("tabs");
    expect(moveBlocker({ ...ok, nameIssues: 1 })).toBe("issues");
    expect(moveBlocker({ ...ok, symlinkIssues: 1 })).toBe("issues");
  });
});
