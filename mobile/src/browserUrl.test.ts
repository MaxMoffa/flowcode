import { describe, expect, it } from "vitest";
import { displayUrl, parseAddress, deskPageToPage, localLinkPage, pageKey, pageLabel, pageToOp, pageSrc, tunnelSrc, parseTyped, sandboxFor, type Page } from "./browserUrl";

const port = (p: number, path = "/"): Page => ({ kind: "port", port: p, path });

describe("parseTyped", () => {
  it("accepts port forms", () => {
    expect(parseTyped("5173", null)).toEqual(port(5173));
    expect(parseTyped(":5173", null)).toEqual(port(5173));
    expect(parseTyped("localhost:5173", null)).toEqual(port(5173));
    expect(parseTyped("127.0.0.1:5173/a/b?x=1", null)).toEqual(port(5173, "/a/b?x=1"));
    expect(parseTyped("http://localhost:5173/x", null)).toEqual(port(5173, "/x"));
    expect(parseTyped("https://localhost:3000", null)).toEqual(port(3000));
    expect(parseTyped("[::1]:5173", null)).toEqual(port(5173));
    expect(parseTyped("localhost:5173?x=1", null)).toEqual(port(5173, "/?x=1"));
  });
  it("rejects foreign hosts and bad ports", () => {
    expect(parseTyped("example.com:80", null)).toBeNull();
    expect(parseTyped("https://example.com", "p1")).toBeNull();
    expect(parseTyped("192.168.1.2:5173", null)).toBeNull();
    expect(parseTyped("localhost:0", null)).toBeNull();
    expect(parseTyped("localhost:65536", null)).toBeNull();
    expect(parseTyped("", "p1")).toBeNull();
    expect(parseTyped("javascript:alert(1)", "p1")).toBeNull();
    expect(parseTyped("index.html", null)).toBeNull();
  });
  it("accepts relative files only with a terminal", () => {
    expect(parseTyped("index.html", "p1")).toEqual({ kind: "file", ptyId: "p1", path: "index.html" });
    expect(parseTyped("dist/index.html", "p1")).toEqual({ kind: "file", ptyId: "p1", path: "dist/index.html" });
    expect(parseTyped("./a.html", "p1")).toEqual({ kind: "file", ptyId: "p1", path: "a.html" });
    expect(parseTyped("../a.html", "p1")).toBeNull();
    expect(parseTyped("5173", "p1")).toEqual(port(5173));
  });
});

describe("tunnelSrc", () => {
  it("is the phone's loopback tunnel with the same path encoding", () => {
    expect(tunnelSrc({ kind: "port", port: 5173, path: "/a/b?x=1" }, 40000)).toBe("http://127.0.0.1:40000/a/b?x=1");
    expect(tunnelSrc({ kind: "port", port: 5173, path: "/" }, 40000)).toBe("http://127.0.0.1:40000/");
    expect(tunnelSrc({ kind: "port", port: 5173, path: "/my page.html#/x" }, 40001)).toBe("http://127.0.0.1:40001/my%20page.html#/x");
  });
});

describe("pageKey", () => {
  it("is the port and the encoded path for a dev-server page", () => {
    expect(pageKey(port(5173, "/a/b?x=1"))).toBe("5173/a/b?x=1");
    expect(pageKey(port(5173))).toBe("5173/");
    expect(pageKey(port(5173, "/my page.html"))).toBe(pageKey(port(5173, "/my%20page.html")));
    expect(pageKey(port(5173, "/100%/a"))).toBe("5173/100%25/a");
    expect(pageKey(port(5173, "/app#/a/b?x=1"))).toBe("5173/app#/a/b?x=1");
    expect(pageKey(port(5173))).not.toBe(pageKey(port(5174)));
  });
});

describe("pageSrc", () => {
  const base = (p: string) => `scheme://x/${p}`;
  it("composes file URLs", () => {
    expect(pageSrc({ kind: "file", ptyId: "p1", path: "dist/my file.html" }, base)).toBe("scheme://x/f/p1/dist/my%20file.html");
  });
  it("encodes literal file names", () => {
    expect(pageSrc({ kind: "file", ptyId: "p1", path: "a%b.html" }, base)).toBe("scheme://x/f/p1/a%25b.html");
    expect(pageSrc({ kind: "file", ptyId: "p1", path: "my page.html" }, base)).toBe("scheme://x/f/p1/my%20page.html");
    expect(pageSrc({ kind: "chatFile", chatId: "c1", path: "a#b.html?x=1#h" }, base)).toBe("scheme://x/c/c1/a%23b.html?x=1#h");
  });
  it("labels and sandboxes", () => {
    expect(pageLabel(port(5173))).toBe("localhost:5173");
    expect(pageLabel(port(5173, "/a"))).toBe("localhost:5173/a");
    expect(sandboxFor(port(1))).toContain("allow-same-origin");
    expect(sandboxFor({ kind: "file", ptyId: "p", path: "a" })).toBe("allow-scripts");
  });
});

describe("localLinkPage", () => {
  it("turns loopback links into ports", () => {
    expect(localLinkPage("http://localhost:5173/login")).toEqual(port(5173, "/login"));
    expect(localLinkPage("http://127.0.0.1:3000")).toEqual(port(3000));
    expect(localLinkPage("http://0.0.0.0:8080/x")).toEqual(port(8080, "/x"));
  });
  it("a loopback link without a port uses the scheme default", () => {
    expect(localLinkPage("http://localhost/x")).toEqual(port(80, "/x"));
    expect(localLinkPage("https://app.localhost/")).toEqual(port(443, "/"));
  });
  it("leaves everything else to the system browser", () => {
    expect(localLinkPage("https://vite.dev/guide")).toBeNull();
    expect(localLinkPage("mailto:a@b.c")).toBeNull();
    expect(localLinkPage("not a url")).toBeNull();
  });
});

describe("desktop tabs", () => {
  it("maps tabs to phone pages", () => {
    expect(deskPageToPage({ id: "a", kind: "url", url: "http://localhost:5173/x?y=1", canBack: false, canForward: false })).toEqual(port(5173, "/x?y=1"));
    expect(deskPageToPage({ id: "a", kind: "url", url: "https://example.com/", canBack: false, canForward: false })).toEqual({ kind: "external", url: "https://example.com/" });
    expect(deskPageToPage({ id: "b", kind: "file", path: "C:\\site\\index.html" })).toEqual({ kind: "deskFile", pageId: "b", name: "index.html" });
    expect(deskPageToPage({ id: "b", kind: "file", path: "/home/me/a b.html" })).toEqual({ kind: "deskFile", pageId: "b", name: "a b.html" });
    expect(deskPageToPage({ id: "c", kind: "pdf", src: "https://x.org/a.pdf" })).toEqual({ kind: "pdf", src: "https://x.org/a.pdf" });
  });
  it("builds the iframe url and label of a desktop file", () => {
    const page: Page = { kind: "deskFile", pageId: "b1", name: "my page.html" };
    const base = (p: string) => `https://flowcode-remote.localhost/${p}`;
    expect(pageSrc(page, base)).toBe(pageSrc({ kind: "file", ptyId: "b1", path: "my page.html" }, (p) => base(p === "f" ? "b" : p)));
    expect(pageLabel(page)).toBe("my page.html");
    expect(sandboxFor(page)).toBe("allow-scripts");
  });
  it("turns a visited page into an op", () => {
    expect(pageToOp(port(5173, "/a?b=1"), "n")).toEqual({ op: "openUrl", url: "http://localhost:5173/a?b=1", nonce: "n" });
    expect(pageToOp({ kind: "chatFile", chatId: "c", path: "x.html" }, "n")).toEqual({ op: "openFile", root: { chatId: "c" }, path: "x.html", nonce: "n" });
    expect(pageToOp({ kind: "file", ptyId: "p", path: "x.html" }, "n")).toEqual({ op: "openFile", root: { ptyId: "p" }, path: "x.html", nonce: "n" });
    expect(pageToOp({ kind: "deskFile", pageId: "b", name: "x.html" }, "n")).toBeNull();
  });
});

describe("parseAddress", () => {
  const web = (url: string) => ({ kind: "external", url });
  const read = (s: string) => parseAddress(s, "p1", null, true);
  it("reads web sites when they can be shown", () => {
    expect(read("example.com")).toEqual(web("https://example.com/"));
    expect(read("vite.dev/guide?x=1")).toEqual(web("https://vite.dev/guide?x=1"));
    expect(read("example.com:8080")).toEqual(web("https://example.com:8080/"));
    expect(read("http://192.168.1.2:5173/")).toEqual(web("http://192.168.1.2:5173/"));
    expect(read("https://example.ch")).toEqual(web("https://example.ch/"));
  });
  it("leaves ports and files as they were", () => {
    expect(read("404")).toEqual(port(404));
    expect(read("localhost:5173")).toEqual(port(5173));
    expect(read("http://localhost:5173/x")).toEqual(port(5173, "/x"));
    expect(read("index.html")).toEqual({ kind: "file", ptyId: "p1", path: "index.html" });
    expect(read("src/app.co.ts")).toEqual({ kind: "file", ptyId: "p1", path: "src/app.co.ts" });
  });
  it("refuses credentials and other schemes", () => {
    expect(read("https://user:pass@example.com")).toBeNull();
    expect(read("user:pass@example.com")).toBeNull();
    expect(read("javascript:alert(1)")).toBeNull();
    expect(read("ftp://example.com")).toBeNull();
  });
  it("is parseTyped without the native view", () => {
    expect(parseAddress("https://example.com", "p1", null, false)).toBeNull();
    expect(parseAddress("example.com", "p1", null, false)).toEqual({ kind: "file", ptyId: "p1", path: "example.com" });
  });
});

describe("displayUrl", () => {
  const ports = new Map([[40000, 5173]]);
  it("maps a tunnel back to the desktop's port", () => {
    expect(displayUrl("http://localhost:40000/a?x=1#h", ports)).toBe("localhost:5173/a?x=1#h");
    expect(displayUrl("http://localhost:3000/", ports)).toBe("localhost:3000");
  });
  it("shortens an outside address", () => {
    expect(displayUrl("https://example.com/", ports)).toBe("example.com");
    expect(displayUrl("http://example.com/a/", ports)).toBe("http://example.com/a");
    expect(displayUrl("about:blank", ports)).toBe("about:blank");
  });
});

describe("tunnelSrc host", () => {
  it("can be localhost", () => {
    expect(tunnelSrc({ kind: "port", port: 5173, path: "/a" }, 40000, "localhost")).toBe("http://localhost:40000/a");
  });
});
