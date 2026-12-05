import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The scripts the backend injects into browser tabs. There is no DOM in this test environment (and no jsdom
// dependency), so this only guards what a typo would break: both must compile, and the page script must expose
// the ops the Rust drivers call. Their behaviour is covered by the manual checks on macOS and Linux.
const read = (name: string) => readFileSync(new URL(`../../src-tauri/src/${name}`, import.meta.url), "utf8");

describe("browser scripts", () => {
  it("the page script compiles and has every op the drivers call", () => {
    const source = read("browser-control.js");
    expect(() => new Function(source)).not.toThrow();
    for (const op of ["snapshot", "locate", "focus", "select", "scroll", "check", "active", "begin", "end", "userAt", "ready", "synthMove", "synthClick", "synthType", "synthKey"]) {
      expect(source).toContain(`case "${op}"`);
    }
  });

  it("the synthetic ops create the events a page listens for", () => {
    const source = read("browser-control.js");
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "contextmenu", "beforeinput", "input", "keydown", "keypress", "keyup"]) {
      expect(source).toContain(`"${type}"`);
    }
    expect(source).toContain("Object.getOwnPropertyDescriptor(proto, \"value\")");
    expect(source).toContain("execCommand(\"insertText\"");
  });

  it("the init script compiles with its names filled in and keeps the Windows dialog policy", () => {
    const source = read("browser-init.js");
    for (const placeholder of ["__FC_BUF__", "__FC_FLAG__", "__FC_MARK__"]) expect(source).toContain(placeholder);
    const filled = source.replace("__FC_BUF__", "__fcTestCon").replace("__FC_FLAG__", "__fcTestDlg").replace("__FC_MARK__", "__fcTestInit");
    expect(() => new Function(filled)).not.toThrow();
    expect(source).toContain('note("alert", message, "accepted")');
    expect(source).toContain('note("confirm", message, "dismissed")');
    expect(source).toContain('note("prompt", message, "dismissed")');
    expect(source).toContain("200");
  });
});
