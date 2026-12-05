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
      // Legacy shared routes are still used by some admin modules. Resolve the
      // cookie audience from the route namespace; never fall back across roles.
      const requestAudience = audience === "legacy"
        ? (req.path.startsWith("/admin/") || req.path.startsWith("/auth/admin/")
            ? "admin"
            : "customer")
        : audience;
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

    const requestAudience = audience === "legacy"
      ? (req.path.startsWith("/admin/") || req.path.startsWith("/auth/admin/") ? "admin" : "customer")
      : audience;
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
