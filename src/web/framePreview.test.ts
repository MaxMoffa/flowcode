import { afterEach, describe, expect, it, vi } from "vitest";
import { setPublicBase } from "./baseUrl";
import { directOf, displayOf, frameSrc, isPortPage, pageUrlOf } from "./framePreview";

const TICKET = "A".repeat(43);

function at(href: string) {
  const u = new URL(href);
  vi.stubGlobal("location", { href: u.href, origin: u.origin, pathname: u.pathname, protocol: u.protocol, host: u.host });
}

afterEach(() => {
  vi.unstubAllGlobals();
  setPublicBase(null);
});

describe("web Browser panel addresses, standalone", () => {
  it("frames the container's dev servers through /t/port", () => {
    at("http://box:3070/");
    expect(frameSrc("http://localhost:5173/app?x=1#h")).toBe("http://box:3070/t/port/5173/app?x=1#h");
    expect(isPortPage("http://localhost:5173/")).toBe(true);
  });
  it("frames the host's own tunnel addresses as they are", () => {
    at("http://box:3070/");
    expect(frameSrc("http://box:3070/t/chat/c1/report.html")).toBe("http://box:3070/t/chat/c1/report.html");
    expect(frameSrc("/t/page/p1/a.html")).toBe("http://box:3070/t/page/p1/a.html");
    expect(isPortPage("/t/chat/c1/a.html")).toBe(false);
  });
  it("does not frame outside sites or other paths of the host", () => {
    at("http://box:3070/");
    expect(frameSrc("https://example.com/")).toBeNull();
    expect(frameSrc("http://box:3070/ws")).toBeNull();
  });
  it("keeps a dev server page under its localhost address", () => {
    at("http://box:3070/");
    expect(pageUrlOf("http://box:3070/t/port/5173/next?a=1")).toBe("http://localhost:5173/next?a=1");
    expect(pageUrlOf("http://box:3070/t/chat/c1/a.html")).toBe("http://box:3070/t/chat/c1/a.html");
  });
  it("shows the address the user knows", () => {
    at("http://box:3070/");
    expect(displayOf("http://box:3070/t/port/5173/app?x=1")).toBe("http://localhost:5173/app?x=1");
    expect(displayOf("/t/chat/c1/dir/a%20b.html")).toBe("dir/a b.html");
    expect(displayOf("https://example.com/")).toBe("https://example.com/");
  });
});

describe("web Browser panel addresses, inside Flow's frame", () => {
  const root = `/space/flowcode/~${TICKET}`;
  it("keeps the frame prefix for the frame and the direct address for a new tab", () => {
    at(`https://flow:3031${root}/`);
    setPublicBase("https://nas:3070");
    expect(frameSrc("http://localhost:5173/a")).toBe(`https://flow:3031${root}/t/port/5173/a`);
    expect(frameSrc(`https://flow:3031${root}/t/chat/c1/x.html`)).toBe(`https://flow:3031${root}/t/chat/c1/x.html`);
    expect(directOf(`${root}/t/chat/c1/x.html`)).toBe("https://nas:3070/t/chat/c1/x.html");
    expect(directOf("http://localhost:5173/a")).toBe("https://nas:3070/t/port/5173/a");
    expect(directOf("https://example.com/")).toBe("https://example.com/");
  });
  it("does not take another space's paths for its own", () => {
    at(`https://flow:3031${root}/`);
    expect(frameSrc("https://flow:3031/t/chat/c1/x.html")).toBeNull();
  });
});
