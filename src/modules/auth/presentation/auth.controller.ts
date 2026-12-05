import { Response, Request } from "express";
import { inject, injectable } from "tsyringe";
import { z } from "zod";
import { AuthService } from "../application/services/auth.service.js";
import { DriveService } from "@/modules/media/infrastructure/drive.service.js";
import { logger } from "@/shared/logger/logger.js";
import { clearAdminAuthCookies, clearCustomerAuthCookies, setAdminAuthCookies, setCustomerAuthCookies } from "./auth-cookies.js";

const isOtpStorageUnavailable = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /connection is closed|stream isn.t writeable|max retries per request|econnrefused|econnreset|etimedout|nr_closed|can.t reach database server|connection terminated|connection timeout|\bp1001\b|\bp1002\b|\bp2024\b|verification is temporarily unavailable/i.test(message);
};

// Validation schemas
const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  phone: z.string().optional(),
  termsAccepted: z.boolean().refine((val) => val === true, {
    message: "You must accept the terms and conditions",
  }),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
});

const resetPasswordSchema = z.object({
  token: z.string(),
  password: z.string().min(8),
});

const updateProfileSchema = z.object({
  firstName: z.string().min(1).max(50).optional(),
  lastName: z.string().min(1).max(50).optional(),
  phone: z.string().regex(/^[6-9]\d{9}$/).optional(),
  email: z.string().email().optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
    .regex(/[a-z]/, "Password must contain at least one lowercase letter")
    .regex(/[0-9]/, "Password must contain at least one number"),
});

@injectable()
export class AuthController {
  constructor(
    @inject(AuthService) private authService: AuthService,
    @inject(DriveService) private driveService: DriveService
  ) {}

  async register(req: Request, res: Response) {
    try {
      const data = registerSchema.parse(req.body);
      const result = await this.authService.register(
        data.email,
        data.password,
        data.firstName,
        data.lastName,
        data.phone,
        data.termsAccepted
      );

      setCustomerAuthCookies(res, result);
      res.status(201).json({
        success: true,
        message: "User registered successfully",
        data: { user: result.user },
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }

  // NEW: Update Profile
  async updateProfile(req: Request, res: Response) {
    try {
      const userId = BigInt(req.user!.userId);
      const data = updateProfileSchema.parse(req.body);

      const updatedUser = await this.authService.updateProfile(userId, data);

      res.json({
        success: true,
        message: "Profile updated successfully",
        data: updatedUser,
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }

  // NEW: Change Password
  async changePassword(req: Request, res: Response) {
    try {
      const userId = BigInt(req.user!.userId);
      const data = changePasswordSchema.parse(req.body);

      const result = await this.authService.changePassword(
        userId,
        data.currentPassword,
        data.newPassword
      );

      res.json({
        success: true,
        message: result.message,
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }

  async sendEmailOtp(req: Request, res: Response) {
    try {
      const data = z.object({ email: z.string().email() }).parse(req.body);
      const result = await this.authService.sendEmailOtp(data.email);
      res.json({ success: true, message: result.message, data: { isNewAccount: result.isNewAccount, requiresTermsAcceptance: result.requiresTermsAcceptance } });
    } catch (error: any) {
      if (isOtpStorageUnavailable(error)) {
        logger.error("Email OTP unavailable because Redis is not connected", error);
        res.status(503).json({
          success: false,
          message: "Verification is temporarily unavailable. Please try again in a moment.",
        });
        return;
      }
      if (error instanceof z.ZodError) {
        res.status(400).json({
          success: false,
          message: "Please enter a valid email address.",
        });
        return;
      }

      const message = error instanceof Error ? error.message : String(error ?? "");
      if (/please wait 60 seconds/i.test(message)) {
        res.status(429).json({
          success: false,
          message: "Please wait a minute before requesting another code.",
        });
        return;
      }

      // Keep provider details (SES identity, IAM, region, SMTP) in server logs.
      // Never expose infrastructure errors or recipient addresses to storefront users.
      logger.error("Unable to send customer email OTP", error);
      res.status(503).json({
        success: false,
        message: "We couldn't send your verification code right now. Please try again shortly.",
      });
    }
  }

  async verifyEmailOtp(req: Request, res: Response) {
    try {
      const data = z.object({
        email: z.string().email(),
        otp: z.string().regex(/^\d{6}$/),
        termsAccepted: z.boolean().optional().default(false),
      }).parse(req.body);
      const result = await this.authService.verifyEmailOtp(data.email, data.otp, data.termsAccepted);
      setCustomerAuthCookies(res, result);
      res.json({
        success: true,
        message: "Signed in successfully",
        data: { user: result.user },
      });
    } catch (error: any) {
      if (isOtpStorageUnavailable(error)) {
  logger.error(
    "Email OTP verification failed because both Redis and PostgreSQL storage are unavailable",
    error
  );        res.status(503).json({
          success: false,
          message: "Verification is temporarily unavailable. Please try again in a moment.",
        });
        return;
      }
      res.status(400).json({
        success: false,
        message: error.message || "Verification failed",
      });
    }
  }

  async login(req: Request, res: Response) {
    try {
      const data = loginSchema.parse(req.body);
      const result = await this.authService.login(data.email, data.password);

      setAdminAuthCookies(res, result);
      res.json({
        success: true,
        message: "Login successful",
        data: { user: result.user },
      });
    } catch (error: any) {
      res.status(401).json({ success: false, message: error.message });
    }
  }

  async refreshToken(req: Request, res: Response) {
    try {
      const refreshToken = req.path.includes("/admin/") ? req.cookies?.refresh_token_admin : req.cookies?.refresh_token_user;

      if (!refreshToken) {
        return res
          .status(401)
          .json({ success: false, message: "No refresh token provided" });
      }

      const tokens = await this.authService.refreshToken(refreshToken);

      if (req.path.includes("/admin/")) setAdminAuthCookies(res, tokens);
      else setCustomerAuthCookies(res, tokens);
      res.json({
        success: true,
        message: "Session refreshed successfully",
      });
    } catch (error: any) {
      res.status(401).json({ success: false, message: error.message });
    }
  }

  async revokeToken(req: Request, res: Response) {
    try {
      const refreshToken = req.path.includes("/admin/") ? req.cookies?.refresh_token_admin : req.cookies?.refresh_token_user;

      if (!refreshToken) {
        return res
          .status(400)
          .json({ success: false, message: "No refresh token provided" });
      }

      await this.authService.revokeToken(refreshToken);
      if (req.path.includes("/admin/")) clearAdminAuthCookies(res);
      else clearCustomerAuthCookies(res);

      res.json({
        success: true,
        message: "Token revoked successfully",
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }

  async logout(req: Request, res: Response) {
    try {
      const userId = BigInt(req.user!.userId);
      await this.authService.logout(userId);
      if (req.path.includes("/admin/")) clearAdminAuthCookies(res);
      else clearCustomerAuthCookies(res);

      res.json({
        success: true,
        message: "Logged out successfully",
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }

  async getProfile(req: Request, res: Response) {
    try {
      const userId = BigInt(req.user!.userId);
      const profile = await this.authService.getProfile(userId);

      res.json({
        success: true,
        data: profile,
      });
    } catch (error: any) {
      res.status(404).json({ success: false, message: error.message });
    }
  }

  async forgotPassword(req: Request, res: Response) {
    try {
      const { email } = req.body;
      if (!email) {
        return res
          .status(400)
          .json({ success: false, message: "Email is required" });
      }

      await this.authService.forgotPassword(email);

      res.json({
        success: true,
        message: "If the email exists, a password reset link has been sent",
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }

  async resetPassword(req: Request, res: Response) {
    try {
      const data = resetPasswordSchema.parse(req.body);
      await this.authService.resetPassword(data.token, data.password);

      res.json({
        success: true,
        message: "Password reset successfully",
      });
    } catch (error: any) {
      res.status(400).json({ success: false, message: error.message });
    }
  }

  // ── GET /api/auth/drive/status ────────────────────────────────────────────
  /**
   * Returns whether the authenticated admin has a connected Google Drive token.
   * Used by the frontend to show connected/disconnected state without making
   * a full folder-listing call.
   */
  async getDriveStatus(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, message: "Unauthorized" });
        return;
      }

      const connected = await this.driveService.isConnected(userId);
      const host = req.get("host") || "";
      const draftId = req.query.draftId ? String(req.query.draftId) : undefined;

      res.json({
        success: true,
        data: {
          connected,
          // Provide the connect URL so the frontend can open it in a new tab or redirect
          connectUrl: connected
            ? null
            : `/api/auth/google?token=${encodeURIComponent(
                req.headers.authorization?.replace("Bearer ", "") || ""
              )}${draftId ? `&draftId=${draftId}` : ""}`,
        },
      });
    } catch (error: any) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  // ── GET /api/auth/google ──────────────────────────────────────────────────
  async redirectToGoogle(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId || (req.query.userId as string);
      if (!userId) {
        res.status(401).json({ success: false, message: "Unauthorized: User ID required" });
        return;
      }

      const host = req.get("host") || "";
      const draftId = req.query.draftId ? String(req.query.draftId) : undefined;
      const authUrl = this.driveService.getAuthUrl(String(userId), host, draftId);
      res.redirect(authUrl);
    } catch (error: any) {
      const statusCode = error.statusCode || 400;
      res.status(statusCode).json({ success: false, message: error.message });
    }
  }

  // ── GET /api/auth/google/callback ─────────────────────────────────────────
  async handleGoogleCallback(req: Request, res: Response): Promise<void> {
    const host = req.get("host") || "";

    try {
      const { code, state, error, error_description } = req.query;

      // Handle denied permissions or OAuth error returned by Google
      if (error) {
        const errorMsg =
          error === "access_denied"
            ? "Access denied: Permissions to Google Drive were not granted"
            : `Google OAuth error: ${error_description || error}`;

        res.status(400).json({
          success: false,
          message: errorMsg,
          error: String(error),
        });
        return;
      }

      // Handle missing required parameters
      if (!code || !state) {
        res.status(400).json({
          success: false,
          message: "Missing required query parameters: code and state are required",
        });
        return;
      }

      // Extract user ID (and optional draftId) securely from state
      const { userId, draftId } = this.driveService.parseState(String(state));

      // Exchange authorization code for tokens, validate refresh token, and upsert
      await this.driveService.saveTokenFromCode(userId, String(code), host);

      // Environment-Aware Redirection to the designated bulk upload view
      const queryParams: Record<string, string> = { drive_connected: "true" };
      if (draftId) {
        queryParams.draftId = draftId;
      }

      const redirectUrl = this.driveService.getFrontendBulkUploadUrl(host, queryParams);
      res.redirect(redirectUrl);
    } catch (error: any) {
      console.error("❌ Google callback error:", error);
      const statusCode = error.statusCode || 500;
      res.status(statusCode).json({
        success: false,
        message: error.message || "Google Authentication failed",
      });
    }
  }
}
