import { describe, expect, it } from "vitest";
import { parseDailyReflectModel } from "../src/learning-tools.js";

describe("dailyReflectModel option", () => {
  it("parses provider/model and variant", () => {
    expect(parseDailyReflectModel("ollama-cloud/glm-5.3-flash")).toEqual({
      providerID: "ollama-cloud",
      id: "glm-5.3-flash",
    });
    expect(parseDailyReflectModel("p/m#v")).toEqual({
      providerID: "p",
      id: "m",
      variant: "v",
    });
    expect(parseDailyReflectModel({ providerID: "p", id: "m" })).toEqual({
      providerID: "p",
      id: "m",
    });
  });

  it("rejects malformed values", () => {
    expect(parseDailyReflectModel(undefined)).toBeUndefined();
    expect(parseDailyReflectModel("no-slash")).toBeUndefined();
    expect(parseDailyReflectModel({ providerID: "p" })).toBeUndefined();
  });
});
