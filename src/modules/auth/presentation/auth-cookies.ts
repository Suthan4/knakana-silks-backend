import type { Response } from "express";

const ACCESS_COOKIE = "access_token";
const REFRESH_COOKIE = "refresh_token";
const ACCESS_MAX_AGE_MS = 60 * 60 * 1000;
const REFRESH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const REFRESH_COOKIE_PATH = "/api/auth/refresh-token";

const cookieBase = {
  httpOnly: true,
  secure:
    process.env.NODE_ENV === "production" ||
    process.env.NODE_ENV === "qa" ||
    process.env.COOKIE_SECURE === "true",
  sameSite: "lax" as const,
};

export function setAuthCookies(
  res: Response,
  tokens: { accessToken: string; refreshToken: string },
): void {
  res.cookie(ACCESS_COOKIE, tokens.accessToken, {
    ...cookieBase,
    path: "/",
    maxAge: ACCESS_MAX_AGE_MS,
  });
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    ...cookieBase,
    path: REFRESH_COOKIE_PATH,
    maxAge: REFRESH_MAX_AGE_MS,
  });
}

export function clearAuthCookies(res: Response): void {
  res.clearCookie(ACCESS_COOKIE, { ...cookieBase, path: "/" });
  res.clearCookie(REFRESH_COOKIE, {
    ...cookieBase,
    path: REFRESH_COOKIE_PATH,
  });
}
