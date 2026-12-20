import { describe, expect, it } from "vitest";
import { buildFirstLoginFlow, buildSetupFlow } from "./setupFlowConfig";

describe("docker flows", () => {
  it("parses the first-run flow in its five-step order", () => {
    const flow = buildSetupFlow({ projects: "~/progetti" });
    expect(flow.steps.map((s) => s.id)).toEqual(["intro", "machine", "account", "agent", "review", "done"]);
  });

  it("parses the first-sign-in flow", () => {
    expect(buildFirstLoginFlow().steps.map((s) => s.id)).toEqual(["intro", "password", "agent", "review", "done"]);
  });
});
