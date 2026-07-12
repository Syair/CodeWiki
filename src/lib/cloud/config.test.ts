import { describe, expect, it } from "vitest";
import { getCloudPublicConfig } from "./config";

describe("getCloudPublicConfig", () => {
  it("keeps Cloud optional for signed-out and offline local use", () => {
    expect(getCloudPublicConfig({})).toBeNull();
  });

  it("accepts only the public runtime pair", () => {
    expect(
      getCloudPublicConfig({
        CODEWIKI_CLOUD_URL: "https://cloud.example.test/",
        CODEWIKI_CLOUD_PUBLISHABLE_KEY: "sb_publishable_public",
        SUPABASE_SERVICE_ROLE_KEY: "must-not-be-read",
      }),
    ).toEqual({
      url: "https://cloud.example.test",
      publishableKey: "sb_publishable_public",
    });
  });
});
