import { describe, expect, it } from "vitest";
import { changeCount, cloneCommand, filterProjects, homeRelative, projectsRoot, typedPath, validFolderName } from "./launcherHelpers";

describe("launcher helpers", () => {
  it("builds and shortens paths under the home", () => {
    expect(projectsRoot("/home/massimo/")).toBe("/home/massimo/progetti");
    expect(homeRelative("/home/massimo/progetti/x", "/home/massimo")).toBe("~/progetti/x");
    expect(homeRelative("/srv/x", "/home/massimo")).toBe("/srv/x");
    expect(homeRelative("/home/massimo", "/home/massimo")).toBe("~");
  });

  it("reads a typed path, and nothing else", () => {
    expect(typedPath("~/progetti/a", "/home/m")).toBe("/home/m/progetti/a");
    expect(typedPath("/srv/data/", "/home/m")).toBe("/srv/data");
    expect(typedPath("~", "/home/m/")).toBe("/home/m");
    expect(typedPath("flow", "/home/m")).toBeNull();
  });

  it("accepts only plain folder names", () => {
    expect(validFolderName("nuovo-progetto")).toBe(true);
    expect(validFolderName("a/b")).toBe(false);
    expect(validFolderName("..")).toBe(false);
    expect(validFolderName("  ")).toBe(false);
  });

  it("quotes the clone URL for the shell", () => {
    expect(cloneCommand(" https://x/y.git ")).toBe("git clone -- 'https://x/y.git'");
    expect(cloneCommand("a'; rm -rf ~ #")).toBe("git clone -- 'a'" + "\\" + "''; rm -rf ~ #'");
  });

  it("counts a changed file once and filters by name", () => {
    const c = (path: string) => ({ path, orig_path: null, status: "M" });
    expect(changeCount({ staged: [c("a")], unstaged: [c("a"), c("b")], untracked: [c("c")], conflicted: [] })).toBe(3);
    expect(filterProjects([{ name: "Flowcode" }, { name: "sito" }], "FLOW")).toEqual([{ name: "Flowcode" }]);
    expect(filterProjects([{ name: "a" }], " ")).toHaveLength(1);
  });
});
