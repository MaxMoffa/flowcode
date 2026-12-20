import { describe, expect, it } from "vitest";
import { loginError } from "./RemoteLoginDialog";

describe("loginError", () => {
  it("maps the backend's strings", () => {
    expect(loginError("invalid").code).toBe("invalid");
    expect(loginError("disabled").code).toBe("disabled");
    expect(loginError(new Error("rate:12"))).toMatchObject({ code: "rate", retryAfterSecs: 12 });
    expect(loginError("boom").code).toBe("network");
  });
});
