import { UserRole } from "@/generated/prisma/enums.js";
import { AdminService } from "@/modules/auth/application/services/admin.service.js";
import { AuthService } from "@/modules/auth/application/services/auth.service.js";
import { Request, Response, NextFunction } from "express";
import { container } from "tsyringe";


declare global {
  namespace Express {
    interface Request {
      user?: {
        userId: string;
        email: string;
        role: UserRole;
      };
    }
  }
}

// Shared legacy module routes (for example /categories and /products) are used
// by both applications. Select the cookie audience from the trusted frontend
// origin when the route itself does not declare /admin in its path.
const ADMIN_FRONTEND_ORIGINS = new Set([
  "https://admin.kankanasilks.com",
  "https://qa.admin.kankanasilks.com",
  "http://localhost:5173",
  "http://localhost:5174",
]);

const resolveRequestAudience = (
  req: Request,
  audience: "customer" | "admin" | "legacy"
): "customer" | "admin" => {
  if (audience !== "legacy") return audience;
  if (req.path.startsWith("/admin/") || req.path.startsWith("/auth/admin/")) {
    return "admin";
  }
  const origin = req.headers.origin;
  return origin && ADMIN_FRONTEND_ORIGINS.has(origin) ? "admin" : "customer";
};

// Authenticate user
const authenticateWithAudience = (audience: "customer" | "admin" | "legacy") => async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const authHeader = req.headers.authorization;
    let token = authHeader && authHeader.startsWith("Bearer ") ? authHeader.substring(7) : null;
    if (!token && typeof req.query?.token === "string") {
      token = req.query.token;
    }
    // Never allow a cookie from the other application to authenticate this request.
    if (!token) {
      const requestAudience = resolveRequestAudience(req, audience);
      const cookieName = requestAudience === "admin" ? "access_token_admin" : "access_token_user";
      if (typeof req.cookies?.[cookieName] === "string") token = req.cookies[cookieName];
    }

    if (!token) {
      return res
        .status(401)
        .json({ success: false, message: "No token provided" });
    }
    const authService = container.resolve(AuthService);
    const payload = authService.verifyAccessToken(token);

    const requestAudience = resolveRequestAudience(req, audience);
    if (requestAudience === "customer" && payload.role !== UserRole.USER) {
      return res.status(403).json({ success: false, message: "Customer account required." });
    }
    if (requestAudience === "admin" && payload.role === UserRole.USER) {
      return res.status(403).json({ success: false, message: "Administrator account required." });
    }
    req.user = payload;
    next();
  } catch (error) {
    return res
      .status(401)
      .json({ success: false, message: "Invalid or expired token" });
  }
};

export const authenticate = authenticateWithAudience("legacy");
export const authenticateCustomer = authenticateWithAudience("customer");
export const authenticateAdmin = authenticateWithAudience("admin");

// Authorize roles
export const authorize = (...allowedRoles: UserRole[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res
        .status(401)
        .json({ success: false, message: "Authentication required" });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res
        .status(403)
        .json({ success: false, message: "Insufficient permissions" });
    }

    next();
  };
};

// Check module permission
export const checkPermission = (
  module: string,
  action: "create" | "read" | "update" | "delete"
) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res
        .status(401)
        .json({ success: false, message: "Authentication required" });
    }

    if (req.user.role === UserRole.USER) {
      return res.status(403).json({ success: false, message: "Administrator account required." });
    }

    // Super admin has all permissions
    if (req.user.role === UserRole.SUPER_ADMIN) {
      return next();
    }

    const adminService = container.resolve(AdminService);
    const hasPermission = await adminService.hasPermission(
      BigInt(req.user.userId),
      module,
      action
    );

    if (!hasPermission) {
      return res.status(403).json({
        success: false,
        message: `You don't have permission to ${action} ${module}`,
      });
    }

    next();
  };
};
