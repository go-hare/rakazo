import { LOCAL_SIGNUP_COOKIE, localSignupKey } from "@rakazo/core/node/local-signup";
import { describe, expect, it } from "vitest";
import { localSignupAdmitter, validLocalSettingsToken } from "./local-settings.js";

const token = "ab".repeat(32);

describe("local settings token and desktop signup admitter", () => {
  it("validates 64-hex tokens in constant time", () => {
    expect(validLocalSettingsToken(undefined, token)).toBe(false);
    expect(validLocalSettingsToken(token, undefined)).toBe(false);
    expect(validLocalSettingsToken(token, "cd".repeat(32))).toBe(false);
    expect(validLocalSettingsToken(token, `${token}x`)).toBe(false);
    expect(validLocalSettingsToken(token, token)).toBe(true);
  });

  it("admits signups only when the desktop stack cookie matches", () => {
    const admit = localSignupAdmitter(token);
    const expectedCookie = localSignupKey(token);
    expect(admit(undefined)).toBe(false);
    expect(admit(new Headers({ cookie: `${LOCAL_SIGNUP_COOKIE}=bad` }))).toBe(false);
    expect(admit(new Headers({ cookie: `${LOCAL_SIGNUP_COOKIE}=${expectedCookie}` }))).toBe(true);
  });
});
