import { describe, expect, it } from "vitest";
import { loginFailure } from "./loginErrors";

describe("loginFailure", () => {
  it("maps the host's refusals", () => {
    expect(loginFailure("invalid")).toEqual({ code: "invalid" });
    expect(loginFailure("disabled")).toEqual({ code: "disabled" });
    expect(loginFailure("rate:42")).toEqual({ code: "rate", retryAfter: 42 });
    expect(loginFailure("rate")).toEqual({ code: "rate", retryAfter: 30 });
    expect(loginFailure(new Error("invalid"))).toEqual({ code: "invalid" });
  });
  it("treats anything else as the network", () => {
    expect(loginFailure("the desktop did not answer")).toEqual({ code: "network" });
    expect(loginFailure(undefined)).toEqual({ code: "network" });
  });
});
