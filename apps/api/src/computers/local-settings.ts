import { timingSafeEqual } from "node:crypto";
import { LOCAL_SIGNUP_COOKIE, localSignupKey } from "@rakazo/core/node/local-signup";
import { parse } from "hono/utils/cookie";

export function validLocalSettingsToken(
  expected: string | undefined,
  supplied: string | undefined,
): boolean {
  return Boolean(
    expected &&
      supplied &&
      /^[a-f0-9]{64}$/.test(expected) &&
      /^[a-f0-9]{64}$/.test(supplied) &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(supplied)),
  );
}

/** Accepts a signup only from the desktop app's own window, the one place its cookie is set. */
export function localSignupAdmitter(stackToken: string) {
  const expected = localSignupKey(stackToken);
  return (headers: Headers | undefined) =>
    validLocalSettingsToken(
      expected,
      parse(headers?.get("cookie") ?? "", LOCAL_SIGNUP_COOKIE)[LOCAL_SIGNUP_COOKIE],
    );
}
