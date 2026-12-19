import { afterEach, describe, expect, it, vi } from "vitest";
import { directUrl, pathPrefix, servicePath, serviceUrl, serviceWsUrl, setPublicBase } from "./baseUrl";

const TICKET = "A".repeat(43);
const FRAME = `/space/flowcode/~${TICKET}`;

function at(url: string) {
  const u = new URL(url);
  vi.stubGlobal("location", { origin: u.origin, host: u.host, protocol: u.protocol, pathname: u.pathname });
}

afterEach(() => {
  setPublicBase(null);
  vi.unstubAllGlobals();
});

describe("standalone: the same addresses as before the helper", () => {
  it("has no prefix at the root of the container", () => {
    at("http://box:7777/");
    expect(pathPrefix()).toBe("");
    expect(servicePath("upload?chat=c1")).toBe("/upload?chat=c1");
    expect(serviceUrl("t/port/3000/a")).toBe("http://box:7777/t/port/3000/a");
    expect(serviceWsUrl("ws")).toBe("ws://box:7777/ws");
  });

  it("uses wss on https", () => {
    at("https://nas.example.ts.net/");
    expect(serviceWsUrl("ws")).toBe("wss://nas.example.ts.net/ws");
  });

  it("does not take a look-alike path for a frame", () => {
    for (const p of ["/space/flowcode/", "/space/flowcode/~short/", `/x${FRAME}/`, `/space/flowcode/~${TICKET}x/`]) {
      expect(pathPrefix(p), p).toBe("");
    }
  });

  it("survives a location without a pathname (tests, workers)", () => {
    vi.stubGlobal("location", { origin: "http://box:7777" });
    expect(serviceUrl("t/chat/c1/a.html")).toBe("http://box:7777/t/chat/c1/a.html");
  });
});

describe("inside the frame of Flow", () => {
  it("hangs every address under the root of the ticket", () => {
    at(`https://flow.example${FRAME}/`);
    expect(pathPrefix()).toBe(FRAME);
    expect(servicePath("/upload?x=1")).toBe(`${FRAME}/upload?x=1`);
    expect(serviceUrl("flow/manifest")).toBe(`https://flow.example${FRAME}/flow/manifest`);
    expect(serviceWsUrl("ws")).toBe(`wss://flow.example${FRAME}/ws`);
  });

  it("sends previews to the public address when the host has one", () => {
    at(`https://flow.example${FRAME}/`);
    expect(directUrl("t/port/3000/")).toBe(`https://flow.example${FRAME}/t/port/3000/`);
    setPublicBase("https://nas.tail1234.ts.net:3070/");
    expect(directUrl("/t/port/3000/")).toBe("https://nas.tail1234.ts.net:3070/t/port/3000/");
  });
});
