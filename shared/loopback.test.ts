import { describe, expect, it } from "vitest";
import { isLoopbackHost, loopbackPort } from "./loopback";

describe("isLoopbackHost", () => {
  it("accepts the loopback names", () => {
    for (const h of ["localhost", "LocalHost", "app.localhost", "127.0.0.1", "127.1.2.3", "[::1]", "::1", "0.0.0.0", "[::]", "localhost."]) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
  });
  it("rejects everything else", () => {
    for (const h of ["", "example.com", "localhost.evil.com", "128.0.0.1", "127.0.0", "192.168.1.5", "notlocalhost", "[::2]"]) {
      expect(isLoopbackHost(h), h).toBe(false);
    }
  });
});

describe("loopbackPort", () => {
  it("reads the port or defaults by scheme", () => {
    expect(loopbackPort("http://127.0.0.1:3000")).toBe(3000);
    expect(loopbackPort("http://[::1]:8080/x")).toBe(8080);
    expect(loopbackPort("http://0.0.0.0:4000")).toBe(4000);
    expect(loopbackPort("http://localhost/x")).toBe(80);
    expect(loopbackPort("https://app.localhost/")).toBe(443);
    expect(loopbackPort("http://localhost:80/")).toBe(80);
  });
  it("is null for non-loopback or non-web addresses", () => {
    expect(loopbackPort("https://example.com:3000")).toBeNull();
    expect(loopbackPort("file:///C:/a")).toBeNull();
    expect(loopbackPort("localhost:3000")).toBeNull();
    expect(loopbackPort("nope")).toBeNull();
  });
});
