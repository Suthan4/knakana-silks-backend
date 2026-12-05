import type { Response } from "express";

const ACCESS_MAX_AGE_MS = 60 * 60 * 1000;
const REFRESH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const cookieBase = {
  httpOnly: true,
  secure:
    process.env.NODE_ENV === "production" ||
    process.env.NODE_ENV === "qa" ||
    process.env.COOKIE_SECURE === "true",
  sameSite: "lax" as const,
};

function setSessionCookies(
  res: Response,
  tokens: { accessToken: string; refreshToken: string },
  audience: "customer" | "admin",
): void {
  const suffix = audience === "admin" ? "_admin" : "_user";
  res.cookie(`access_token${suffix}`, tokens.accessToken, {
    ...cookieBase,
    path: "/",
    maxAge: ACCESS_MAX_AGE_MS,
  });
  res.cookie(`refresh_token${suffix}`, tokens.refreshToken, {
    ...cookieBase,
    path: `/api/auth/${audience}/refresh-token`,
    maxAge: REFRESH_MAX_AGE_MS,
  });
}

export function setCustomerAuthCookies(
  res: Response,
  tokens: { accessToken: string; refreshToken: string },
): void {
  setSessionCookies(res, tokens, "customer");
}

export function setAdminAuthCookies(
  res: Response,
  tokens: { accessToken: string; refreshToken: string },
): void {
  setSessionCookies(res, tokens, "admin");
}

function clearSessionCookies(res: Response, audience: "customer" | "admin"): void {
  const suffix = audience === "admin" ? "_admin" : "_user";
  res.clearCookie(`access_token${suffix}`, { ...cookieBase, path: "/" });
  res.clearCookie(`refresh_token${suffix}`, {
    ...cookieBase,
    path: `/api/auth/${audience}/refresh-token`,
  });
}

export function clearCustomerAuthCookies(res: Response): void {
  clearSessionCookies(res, "customer");
}

export function clearAdminAuthCookies(res: Response): void {
  clearSessionCookies(res, "admin");
}

// Legacy aliases are retained only for callers not yet migrated.
export const setAuthCookies = setCustomerAuthCookies;
export const clearAuthCookies = clearCustomerAuthCookies;
