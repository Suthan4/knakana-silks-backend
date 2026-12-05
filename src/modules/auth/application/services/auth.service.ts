import { injectable, inject } from "tsyringe";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { redisClient } from "@/config/redis.config.js";
import { sendLoginOtpEmail } from "./email.service.js";
import { IRefreshTokenRepository } from "../../interface/Irefreshtokenrepository.js";
import { UserRole } from "../../../../generated/prisma/enums.js";
import { sendPasswordResetEmail } from "./email.service.js";
import { PrismaClient } from "@/generated/prisma/client.js";
import { logger } from "@/shared/logger/logger.js";
import { IUserRepository } from "../../interface/Iuserrepository.js";


const JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "your-secret-key";
const JWT_REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET || "your-refresh-secret";
const OTP_HASH_SECRET = process.env.OTP_HASH_SECRET || JWT_ACCESS_SECRET;
const OTP_TTL_SECONDS = 300;
const OTP_RESEND_SECONDS = 60;
const OTP_MAX_ATTEMPTS = 5;

const hashEmailOtp = (email: string, otp: string): string =>
  createHmac("sha256", OTP_HASH_SECRET).update(`${email}:${otp}`).digest("hex");

const safeHashEquals = (storedHash: string, submittedHash: string): boolean => {
  const stored = Buffer.from(storedHash, "hex");
  const submitted = Buffer.from(submittedHash, "hex");
  return stored.length === submitted.length && timingSafeEqual(stored, submitted);
};

const REDIS_ISSUE_OTP_SCRIPT = `
  if redis.call("EXISTS", KEYS[1]) == 1 then return 0 end
  redis.call("SET", KEYS[1], "1", "EX", ARGV[1])
  redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])
  redis.call("DEL", KEYS[3])
  return 1
`;

const REDIS_VERIFY_OTP_SCRIPT = `
  local stored = redis.call("GET", KEYS[1])
  if not stored then return -1 end
  local attempts = tonumber(redis.call("GET", KEYS[2]) or "0")
  if attempts >= tonumber(ARGV[2]) then
    redis.call("DEL", KEYS[1])
    return -2
  end
  if stored ~= ARGV[1] then
    local nextAttempts = redis.call("INCR", KEYS[2])
    redis.call("EXPIRE", KEYS[2], ARGV[3])
    if nextAttempts >= tonumber(ARGV[2]) then
      redis.call("DEL", KEYS[1])
      return -2
    end
    return 0
  end
  redis.call("DEL", KEYS[1], KEYS[2], KEYS[3])
  return 1
`;

interface TokenPayload {
  userId: string;
  email: string;
  role: UserRole;
}

interface ResetPasswordPayload {
  userId: string;
  email: string;
}

@injectable()
export class AuthService {
  constructor(
    @inject("IUserRepository") private userRepository: IUserRepository,
    @inject("IRefreshTokenRepository")
    private refreshTokenRepository: IRefreshTokenRepository,
    @inject(PrismaClient) private prisma: PrismaClient
  ) {}


  private async storeDatabaseOtp(email: string, otpHash: string): Promise<boolean> {
    await this.prisma.emailOtpChallenge.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } } });
    const now = new Date();
    const expiresAt = new Date(now.getTime() + OTP_TTL_SECONDS * 1000);
    const resendAfter = new Date(now.getTime() + OTP_RESEND_SECONDS * 1000);

    const rows = await this.prisma.$queryRaw<Array<{ id: bigint }>>`
INSERT INTO "email_otp_challenges"
  ("email", "otpHash", "expiresAt", "resendAfter", "attempts", "consumedAt", "createdAt", "updatedAt")
VALUES
  (${email}, ${otpHash}, ${expiresAt}, ${resendAfter}, 0, NULL, NOW(), NOW())
ON CONFLICT ("email") DO UPDATE SET
  "otpHash" = EXCLUDED."otpHash",
  "expiresAt" = EXCLUDED."expiresAt",
  "resendAfter" = EXCLUDED."resendAfter",
  "attempts" = 0,
  "consumedAt" = NULL,
  "updatedAt" = NOW()
WHERE "email_otp_challenges"."resendAfter" <= NOW()
RETURNING "id"
`;
    return rows.length > 0;
  }

  private async recordDatabaseOtpFailure(email: string): Promise<void> {
    await this.prisma.$executeRaw`
UPDATE "email_otp_challenges"
SET
  "attempts" = LEAST("attempts" + 1, ${OTP_MAX_ATTEMPTS}),
  "consumedAt" = CASE WHEN "attempts" + 1 >= ${OTP_MAX_ATTEMPTS} THEN NOW() ELSE "consumedAt" END,
  "updatedAt" = NOW()
WHERE "email" = ${email}
  AND "attempts" < ${OTP_MAX_ATTEMPTS}
  AND "consumedAt" IS NULL
  AND "expiresAt" > NOW()
`;
  }

  private async verifyDatabaseOtp(email: string, submittedHash: string): Promise<void> {
    const challenge = await this.prisma.emailOtpChallenge.findUnique({ where: { email } });
    const now = new Date();

    if (!challenge || challenge.consumedAt || challenge.expiresAt <= now) {
      throw new Error("Invalid or expired verification code");
    }
    if (challenge.attempts >= OTP_MAX_ATTEMPTS) {
      throw new Error("Too many incorrect attempts. Please request a new code");
    }

    if (!safeHashEquals(challenge.otpHash, submittedHash)) {
      const updated = await this.prisma.$queryRaw<Array<{ attempts: number }>>`
UPDATE "email_otp_challenges"
SET
  "attempts" = "attempts" + 1,
  "consumedAt" = CASE WHEN "attempts" + 1 >= ${OTP_MAX_ATTEMPTS} THEN NOW() ELSE "consumedAt" END,
  "updatedAt" = NOW()
WHERE "id" = ${challenge.id}
  AND "attempts" < ${OTP_MAX_ATTEMPTS}
  AND "consumedAt" IS NULL
  AND "expiresAt" > NOW()
RETURNING "attempts"
`;
      const attempts = updated[0]?.attempts ?? OTP_MAX_ATTEMPTS;
      if (attempts >= OTP_MAX_ATTEMPTS) {
        throw new Error("Too many incorrect attempts. Please request a new code");
      }
      throw new Error("Invalid or expired verification code");
    }

    const consumed = await this.prisma.$queryRaw<Array<{ id: bigint }>>`
UPDATE "email_otp_challenges"
SET "consumedAt" = NOW(), "updatedAt" = NOW()
WHERE "id" = ${challenge.id}
  AND "attempts" < ${OTP_MAX_ATTEMPTS}
  AND "consumedAt" IS NULL
  AND "expiresAt" > NOW()
RETURNING "id"
`;
    if (consumed.length === 0) {
      throw new Error("Invalid or expired verification code");
    }
  }

  async sendEmailOtp(rawEmail: string) {
    const email = rawEmail.trim().toLowerCase();
    const existingUser = await this.userRepository.findByEmail(email);
    const isNewAccount = !existingUser;
    const otp = randomInt(100000, 1000000).toString();
    const otpHash = hashEmailOtp(email, otp);
    const cooldownKey = `auth:email-otp-cooldown:${email}`;
    const otpKey = `auth:email-otp:${email}`;
    const attemptsKey = `auth:email-otp-attempts:${email}`;
    let redisStored = false;
    let databaseStored = false;

    try {
      const result = Number(await redisClient.eval(
        REDIS_ISSUE_OTP_SCRIPT,
        3,
        cooldownKey,
        otpKey,
        attemptsKey,
        OTP_RESEND_SECONDS.toString(),
        otpHash,
        OTP_TTL_SECONDS.toString()
      ));
      if (result === 0) {
        throw new Error("Please wait 60 seconds before requesting another code");
      }
      redisStored = result === 1;
    } catch (error) {
      if (error instanceof Error && error.message.includes("Please wait 60 seconds")) {
        throw error;
      }
      logger.warn("Redis OTP storage unavailable; using PostgreSQL fallback", {
        email,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // Keep a hashed PostgreSQL copy so verification can continue if Redis
    // disconnects after the email has been sent. Redis remains the fast path.
    try {
      databaseStored = await this.storeDatabaseOtp(email, otpHash);
      if (!databaseStored) {
        if (redisStored) {
          await redisClient.del(cooldownKey, otpKey, attemptsKey).catch(() => undefined);
        }
        throw new Error("Please wait 60 seconds before requesting another code");
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("Please wait 60 seconds")) {
        throw error;
      }
      if (!redisStored) {
        logger.error("Both Redis and PostgreSQL OTP storage failed", error, { email });
        throw new Error("Verification is temporarily unavailable. Please try again in a moment");
      }
      logger.warn("PostgreSQL OTP backup could not be stored; Redis remains available", {
        email,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      await sendLoginOtpEmail(email, otp);
    } catch (error) {
      if (redisStored) {
        await redisClient.del(cooldownKey, otpKey, attemptsKey).catch(() => undefined);
      }
      if (databaseStored) {
        await this.prisma.emailOtpChallenge.deleteMany({ where: { email, otpHash } }).catch(() => undefined);
      }
      throw error;
    }

    return {
      message: "Verification code sent",
      isNewAccount,
      requiresTermsAcceptance: !existingUser || !existingUser.termsAccepted,
    };
  }

  async verifyEmailOtp(rawEmail: string, rawOtp: string, termsAccepted = false) {
    const email = rawEmail.trim().toLowerCase();
    const user = await this.userRepository.findByEmail(email);

    if (user && user.role !== UserRole.USER) {
      throw new Error("Please use the admin sign-in page");
    }
    if (user && !user.isActive) {
      throw new Error("Account is deactivated");
    }
    if ((!user || !user.termsAccepted) && !termsAccepted) {
      throw new Error("Please accept the Terms of Service and Privacy Policy before continuing");
    }

    const otpHash = hashEmailOtp(email, rawOtp);
    const otpKey = `auth:email-otp:${email}`;
    const attemptsKey = `auth:email-otp-attempts:${email}`;
    const cooldownKey = `auth:email-otp-cooldown:${email}`;
    let redisResult = -1;

    try {
      redisResult = Number(await redisClient.eval(
        REDIS_VERIFY_OTP_SCRIPT,
        3,
        otpKey,
        attemptsKey,
        cooldownKey,
        otpHash,
        OTP_MAX_ATTEMPTS.toString(),
        OTP_TTL_SECONDS.toString()
      ));
    } catch (error) {
      logger.warn("Redis OTP verification unavailable; checking PostgreSQL fallback", {
        email,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (redisResult === 1) {
      // Consume the shadow record too, otherwise a Redis outage could allow
      // the same code to be replayed through the database fallback.
      await this.prisma.emailOtpChallenge.updateMany({
        where: { email, otpHash, consumedAt: null },
        data: { consumedAt: new Date() },
      });
    } else if (redisResult === 0) {
      await this.recordDatabaseOtpFailure(email).catch((error) => {
        logger.warn("Could not mirror failed Redis OTP attempt to PostgreSQL", {
          email,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      throw new Error("Invalid or expired verification code");
    } else if (redisResult === -2) {
      await this.prisma.emailOtpChallenge.updateMany({
        where: { email, consumedAt: null },
        data: { attempts: OTP_MAX_ATTEMPTS, consumedAt: new Date() },
      }).catch((error) => {
        logger.warn("Could not mirror Redis OTP lockout to PostgreSQL", {
          email,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      throw new Error("Too many incorrect attempts. Please request a new code");
    } else {
      await this.verifyDatabaseOtp(email, otpHash);
      // Best-effort cleanup if Redis recovered while the DB fallback was used.
      await redisClient.del(otpKey, attemptsKey, cooldownKey).catch(() => undefined);
    }

    let authenticatedUser = user;
    if (!authenticatedUser) {
      const randomPassword = await bcrypt.hash(randomUUID(), 10);
      const firstName = email.split("@")[0].replace(/[._-]+/g, " ").trim().slice(0, 50) || "Customer";
      authenticatedUser = await this.userRepository.create({
        email,
        password: randomPassword,
        firstName,
        lastName: "",
        role: UserRole.USER,
        termsAccepted: true,
        emailVerified: true,
      });
    } else if (!authenticatedUser.emailVerified || (!authenticatedUser.termsAccepted && termsAccepted)) {
      authenticatedUser = await this.userRepository.update(authenticatedUser.id, {
        emailVerified: true,
        ...(termsAccepted ? { termsAccepted: true } : {}),
      });
    }

    const tokens = this.generateTokens({
      userId: authenticatedUser.id.toString(),
      email: authenticatedUser.email,
      role: authenticatedUser.role,
    });
    await this.saveRefreshToken(authenticatedUser.id, tokens.refreshToken);

    const safeUser = {
      id: authenticatedUser.id.toString(),
      email: authenticatedUser.email,
      firstName: authenticatedUser.firstName,
      lastName: authenticatedUser.lastName,
      phone: authenticatedUser.phone,
      role: authenticatedUser.role,
      isActive: authenticatedUser.isActive,
    };
    return { user: safeUser, ...tokens };
  }

  // Register
  async register(
    email: string,
    password: string,
    firstName: string,
    lastName: string,
    phone?: string,
    termsAccepted?:boolean,
  ) {
    const existingUser = await this.userRepository.findByEmail(email);
    if (existingUser) throw new Error("User already exists");

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await this.userRepository.create({
      email,
      password: hashedPassword,
      firstName,
      lastName,
      phone,
      role: UserRole.USER,
      termsAccepted
    });

    const tokens = this.generateTokens({
      userId: user.id.toString(),
      email: user.email,
      role: user.role,
    });

    await this.saveRefreshToken(user.id, tokens.refreshToken);

    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        phone: user.phone,
        role: user.role,
        isActive: user.isActive,
        termsAccepted: user.termsAccepted
      },
      ...tokens,
    };
  }

    // Update Profile (NEW)
  async updateProfile(
    userId: bigint,
    data: {
      firstName?: string;
      lastName?: string;
      phone?: string;
      email?: string;
    }
  ) {
    const user = await this.userRepository.findById(userId);
    if (!user) throw new Error("User not found");

    // If email is being updated, check if it's already taken by another user
    if (data.email && data.email !== user.email) {
      const existingUser = await this.userRepository.findByEmail(data.email);
      if (existingUser && existingUser.id !== userId) {
        throw new Error("Email already in use");
      }
    }

    // Update user
    const updatedUser = await this.userRepository.update(userId, {
      firstName: data.firstName,
      lastName: data.lastName,
      phone: data.phone,
      email: data.email,
    });

    const { password: _, ...userWithoutPassword } = updatedUser;
    return userWithoutPassword;
  }

    // Change Password (NEW)
  async changePassword(
    userId: bigint,
    currentPassword: string,
    newPassword: string
  ) {
    const user = await this.userRepository.findById(userId);
    if (!user) throw new Error("User not found");

    // Verify current password
    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isPasswordValid) throw new Error("Current password is incorrect");

    // Hash and update new password
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await this.userRepository.update(userId, { password: hashedPassword });

    // Revoke all refresh tokens for security
    await this.refreshTokenRepository.deleteByUserId(userId);

    return { message: "Password changed successfully. Please login again." };
  }

  // Login
  async login(email: string, password: string) {
    const user = await this.userRepository.findByEmail(email);
    if (!user) throw new Error("Invalid credentials");
    if (user.role === UserRole.USER) throw new Error("Customers must sign in using email verification");
    if (!user.isActive) throw new Error("Account is deactivated");

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) throw new Error("Invalid credentials");

    const tokens = this.generateTokens({
      userId: user.id.toString(),
      email: user.email,
      role: user.role,
    });

    await this.saveRefreshToken(user.id, tokens.refreshToken);

    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        phone: user.phone,
        role: user.role,
        isActive: user.isActive,
      },
      ...tokens,
    };
  }

  // Refresh Token
  async refreshToken(refreshToken: string) {
    const payload = jwt.verify(
      refreshToken,
      JWT_REFRESH_SECRET
    ) as TokenPayload;

    const storedToken = await this.refreshTokenRepository.findByToken(
      refreshToken
    );
    if (!storedToken || storedToken.expiresAt < new Date()) {
      throw new Error("Invalid or expired refresh token");
    }

    const user = await this.userRepository.findById(BigInt(payload.userId));
    if (!user || !user.isActive) throw new Error("User not found or inactive");

    // Delete old token
    await this.refreshTokenRepository.deleteByToken(refreshToken);

    // Generate new tokens
    const tokens = this.generateTokens({
      userId: user.id.toString(),
      email: user.email,
      role: user.role,
    });

    await this.saveRefreshToken(user.id, tokens.refreshToken);

    return tokens;
  }

  // Revoke Token
  async revokeToken(refreshToken: string) {
    await this.refreshTokenRepository.deleteByToken(refreshToken);
  }

  // Logout (revoke all tokens for user)
  async logout(userId: bigint) {
    await this.refreshTokenRepository.deleteByUserId(userId);
  }

  // Forgot Password
  async forgotPassword(email: string) {
    const user = await this.userRepository.findByEmail(email);
    if (!user) return; // Don't reveal if user exists

    const resetToken = jwt.sign(
      {
        userId: user.id.toString(),
        email: user.email,
      },
      JWT_ACCESS_SECRET,
      {
        expiresIn: "1h",
      }
    );

    await sendPasswordResetEmail(user.email, resetToken);
  }

  // Reset Password
  async resetPassword(token: string, newPassword: string) {
    const payload = jwt.verify(
      token,
      JWT_ACCESS_SECRET
    ) as ResetPasswordPayload;

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    await this.userRepository.update(BigInt(payload.userId), {
      password: hashedPassword,
    });

    // ✅ optional but recommended: revoke all refresh tokens
    await this.refreshTokenRepository.deleteByUserId(BigInt(payload.userId));
  }

  // Get user profile
  async getProfile(userId: bigint) {
    const user = await this.userRepository.findById(userId);
    if (!user) throw new Error("User not found");

    // Get permissions separately
    const { password, ...userWithoutPassword } = user;
    return userWithoutPassword;
  }

  // Generate tokens
  generateTokens(payload: TokenPayload) {
    const accessToken = jwt.sign(payload, JWT_ACCESS_SECRET, {
      expiresIn: "1h",
    });
    const refreshToken = jwt.sign(payload, JWT_REFRESH_SECRET, {
      expiresIn: "7d",
    });
    return { accessToken, refreshToken };
  }

  // Save refresh token
  async saveRefreshToken(userId: bigint, token: string) {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    await this.refreshTokenRepository.create(userId, token, expiresAt);
  }

  // Verify token
  verifyAccessToken(token: string): TokenPayload {
    return jwt.verify(token, JWT_ACCESS_SECRET) as TokenPayload;
  }
}