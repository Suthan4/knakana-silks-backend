import type { Request, Response, NextFunction } from "express";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function configuredOrigins(): Set<string> {
  const values = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return new Set(values);
}

/**
 * SameSite=Lax is defense in depth, not a replacement for origin validation.
 * Requests without cookies are allowed through for signed provider webhooks
 * and server-to-server integrations. Browser cookie-authenticated mutations
 * must carry an explicitly allowed Origin header.
 */
export function csrfOriginMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!MUTATING_METHODS.has(req.method)) return next();

  const origin = req.get("origin");
  const hasAuthCookie =
    Boolean(req.cookies?.access_token) ||
    Boolean(req.cookies?.refresh_token);

  if (!origin) {
    if (hasAuthCookie) {
      res.status(403).json({ success: false, message: "Origin header required" });
      return;
    }
    return next();
  }

  if (!configuredOrigins().has(origin)) {
    res.status(403).json({ success: false, message: "Request origin is not allowed" });
    return;
  }

  next();
}
