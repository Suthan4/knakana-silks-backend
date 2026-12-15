import { Router, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getPrismaClient } from "@/lib/database/prisma.js";

const router = Router();
const prisma = getPrismaClient;
const SITE_URL = (process.env.FRONTEND_URL || "https://www.kankanasilks.com").replace(/\/+$/, "");
const ADMIN_EMAIL = process.env.LEADS_NOTIFICATION_EMAIL || "admin@kankanasilks.com";

const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many requests. Please wait and try again." },
});

const emailSchema = z.string().trim().email().max(254);
const phoneSchema = z.string().trim().regex(/^\+?[0-9\s()-]{8,24}$/);
const idSchema = z.string().trim().regex(/^\d{1,18}$/);
const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char] ?? char);

const leadSchema = z.object({
  name: z.string().trim().max(80).optional().default(""),
  phone: z.string().trim().max(24).optional().default(""),
  email: z.union([emailSchema, z.literal("")]).optional().default(""),
  interest: z.string().trim().min(2).max(80).optional().default("Personal saree assistance"),
  message: z.string().trim().max(1000).optional().default(""),
  source: z.string().trim().min(1).max(80).optional().default("website"),
  pageUrl: z.string().trim().max(500).optional().default(""),
  consent: z.literal(true),
  website: z.string().max(120).optional().default(""),
  leadType: z.enum(["GENERAL", "PRODUCT", "AVAILABILITY", "FIRST_ORDER", "ABANDONED_CART"]).optional().default("GENERAL"),
  productId: idSchema.optional(),
  variantId: idSchema.optional(),
  productSlug: z.string().trim().max(180).optional(),
  categorySlug: z.string().trim().max(120).optional(),
  productName: z.string().trim().max(180).optional(),
});

router.post("/leads", publicLimiter, async (req: Request, res: Response) => {
  const parsed = leadSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Please provide valid enquiry details and consent." });
    return;
  }

  const lead = parsed.data;
  if (lead.website.trim()) {
    res.status(201).json({ success: true, message: "Your enquiry has been received." });
    return;
  }

  const phone = lead.phone.replace(/[\s()-]/g, "");
  if (lead.leadType === "GENERAL" && (lead.name.length < 2 || !phoneSchema.safeParse(lead.phone).success)) {
    res.status(400).json({ success: false, message: "Please enter a valid name and phone number." });
    return;
  }
  if (lead.phone && !phoneSchema.safeParse(lead.phone).success) {
    res.status(400).json({ success: false, message: "Please enter a valid phone number." });
    return;
  }
  if (lead.leadType !== "GENERAL" && !lead.email && !phone) {
    res.status(400).json({ success: false, message: "Please provide an email address or phone number." });
    return;
  }
  if (lead.leadType === "PRODUCT" && !lead.productId) {
    res.status(400).json({ success: false, message: "Product information is required." });
    return;
  }

  try {
    let productId: bigint | null = null;
    let variantId: bigint | null = null;
    let productName = lead.productName || null;
    let productSlug = lead.productSlug || null;
    let categorySlug = lead.categorySlug || null;

    if (lead.productId) {
      productId = BigInt(lead.productId);
      variantId = lead.variantId ? BigInt(lead.variantId) : null;
      const product = await prisma.product.findUnique({
        where: { id: productId },
        select: { id: true, name: true, slug: true, category: { select: { slug: true } } },
      });
      if (!product) {
        res.status(404).json({ success: false, message: "This product is no longer available." });
        return;
      }
      if (variantId) {
        const variant = await prisma.productVariant.findFirst({
          where: { id: variantId, productId },
          select: { id: true },
        });
        if (!variant) {
          res.status(400).json({ success: false, message: "Please select a valid product option." });
          return;
        }
      }
      productName = product.name;
      productSlug = product.slug;
      categorySlug = product.category?.slug ?? null;
    }

    const leadId = await prisma.$transaction(async (tx) => {
      const inserted = await tx.$queryRawUnsafe<Array<{ id: bigint }>>(
        'INSERT INTO "website_leads" ("name","phone","email","interest","message","source","pageUrl","consent","leadType","productId","variantId","productSlug","categorySlug","productName") VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,$8,$9,$10,$11,$12,$13) RETURNING "id"',
        lead.name || null, phone || null, lead.email || null, lead.interest,
        lead.message || null, lead.source, lead.pageUrl || null, lead.leadType,
        productId, variantId, productSlug, categorySlug, productName,
      );
      const id = inserted[0]?.id?.toString() || "unknown";
      const details = [
        "A new Kankana Silks website enquiry was received.",
        "Lead ID: " + id,
        "Type: " + lead.leadType,
        "Name: " + (lead.name || "Not provided"),
        "Phone: " + (phone || "Not provided"),
        "Email: " + (lead.email || "Not provided"),
        "Interest: " + lead.interest,
        "Product: " + (productName || "Not provided"),
        "Message: " + (lead.message || "Not provided"),
        "Source: " + lead.source,
        "Page: " + (lead.pageUrl || "Not provided"),
      ];
      await tx.$executeRawUnsafe(
        'INSERT INTO "email_jobs" ("recipient","subject","html") VALUES ($1,$2,$3)',
        ADMIN_EMAIL,
        "New website enquiry — Kankana Silks #" + id,
        "<h2>New website enquiry</h2><pre>" + escapeHtml(details.join("\n")) + "</pre>",
      );
      return id;
    });

    res.status(201).json({ success: true, message: "Your enquiry has been received.", data: { leadId } });
  } catch (error) {
    console.error("Unable to save website lead", error);
    res.status(500).json({ success: false, message: "We couldn't submit your enquiry. Please try again." });
  }
});

const availabilitySchema = z.object({
  productId: idSchema,
  variantId: idSchema.optional(),
  email: emailSchema,
  phone: z.string().trim().max(24).optional().default(""),
  consent: z.literal(true),
});

router.post("/product-availability", publicLimiter, async (req: Request, res: Response) => {
  const parsed = availabilitySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "A valid email and contact consent are required." });
    return;
  }
  const data = parsed.data;

  if (data.phone && !phoneSchema.safeParse(data.phone).success) {
    res.status(400).json({ success: false, message: "Please enter a valid phone number." });
    return;
  }

  try {
    const productId = BigInt(data.productId);
    const variantId = data.variantId ? BigInt(data.variantId) : null;
    const product = await prisma.product.findUnique({
      where: { id: productId },
      select: { id: true, name: true, slug: true, category: { select: { slug: true } } },
    });
    if (!product) {
      res.status(404).json({ success: false, message: "This product is no longer available." });
      return;
    }
    if (variantId) {
      const variant = await prisma.productVariant.findFirst({
        where: { id: variantId, productId },
        select: { id: true },
      });
      if (!variant) {
        res.status(400).json({ success: false, message: "Please select a valid product option." });
        return;
      }
    }

    const existing = await prisma.productAvailabilitySubscription.findFirst({
      where: { productId, variantId, email: data.email.toLowerCase(), status: { in: ["ACTIVE", "QUEUED"] } },
      select: { id: true },
    });
    if (!existing) {
      await prisma.productAvailabilitySubscription.create({
        data: {
          productId, variantId, productSlug: product.slug,
          categorySlug: product.category?.slug ?? null,
          productName: product.name, email: data.email.toLowerCase(),
          phone: data.phone.replace(/[\s()-]/g, "") || null, consent: true,
        },
      });
    }

    res.status(201).json({ success: true, message: "We'll email you when this saree is available." });
  } catch (error) {
    console.error("Unable to create product availability subscription", error);
    res.status(500).json({ success: false, message: "Unable to save your alert. Please try again." });
  }
});

const cartRecoverySchema = z.object({
  email: emailSchema,
  name: z.string().trim().max(80).optional().default(""),
  consent: z.literal(true),
  cartItems: z.array(z.object({
    productId: idSchema,
    variantId: idSchema.optional(),
    quantity: z.number().int().min(1).max(10),
  })).min(1).max(30),
});

router.post("/cart-recovery", publicLimiter, async (req: Request, res: Response) => {
  const parsed = cartRecoverySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Please enter a valid email and agree to receive one cart reminder." });
    return;
  }
  const data = parsed.data;

  try {
    const productIds = [...new Set(data.cartItems.map((item) => item.productId))].map((id) => BigInt(id));
    const products = await prisma.product.findMany({
      where: { id: { in: productIds }, isActive: true },
      select: { id: true, name: true, slug: true, sellingPrice: true, media: { where: { type: "IMAGE", isActive: true }, orderBy: { order: "asc" }, take: 1, select: { url: true } } },
    });
    const productMap = new Map(products.map((product) => [product.id.toString(), product]));
    const snapshot: Array<Record<string, string | number | null>> = [];
    for (const item of data.cartItems) {
      const product = productMap.get(item.productId);
      if (!product) continue;
      let variantName = "";
      let price = Number(product.sellingPrice);
      if (item.variantId) {
        const variant = await prisma.productVariant.findFirst({
          where: { id: BigInt(item.variantId), productId: product.id },
          select: { price: true, sellingPrice: true, color: true, size: true, fabric: true },
        });
        if (!variant) continue;
        price = Number(variant.sellingPrice ?? variant.price);
        variantName = [variant.color, variant.size, variant.fabric].filter(Boolean).join(" / ");
      }
      snapshot.push({
        productId: item.productId, variantId: item.variantId ?? null,
        quantity: item.quantity, name: product.name, slug: product.slug,
        variantName, price, image: product.media[0]?.url ?? null,
      });
    }
    if (snapshot.length === 0) {
      res.status(400).json({ success: false, message: "Your cart items are no longer available." });
      return;
    }

    const token = randomUUID();
    const normalizedEmail = data.email.toLowerCase();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${normalizedEmail}))`;
      // Keep at most one pending cart reminder per email. A newer opt-in
      // refreshes the snapshot and invalidates the older recovery link.
      const previous = await tx.abandonedCartReminder.findMany({
        where: {
          email: normalizedEmail,
          status: { in: ["SCHEDULED", "QUEUED"] },
        },
        select: { id: true, emailJobId: true },
      });
      if (previous.length > 0) {
        await tx.abandonedCartReminder.updateMany({
          where: {
            id: { in: previous.map((item) => item.id) },
            status: { in: ["SCHEDULED", "QUEUED"] },
          },
          data: { status: "CANCELLED" },
        });
        const previousJobIds = previous
          .map((item) => item.emailJobId)
          .filter((id): id is bigint => id !== null);
        if (previousJobIds.length > 0) {
          await tx.emailJob.updateMany({
            where: { id: { in: previousJobIds }, status: { in: ["PENDING", "PROCESSING"] } },
            data: { status: "CANCELLED", lockedAt: null },
          });
        }
      }

      await tx.abandonedCartReminder.create({
        data: {
          token,
          email: normalizedEmail,
          name: data.name || null,
          cartSnapshot: snapshot,
          status: "SCHEDULED",
          scheduledFor: new Date(Date.now() + 60 * 60 * 1000),
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });
    });
    res.status(201).json({ success: true, message: "We'll send one reminder with your saved cart in about an hour." });
  } catch (error) {
    console.error("Unable to schedule cart recovery", error);
    res.status(500).json({ success: false, message: "Unable to schedule your cart reminder." });
  }
});

router.get("/cart-recovery/:token", async (req: Request, res: Response) => {
  const token = String(req.params.token || "");
  if (!/^[0-9a-f-]{36}$/i.test(token)) {
    res.status(400).json({ success: false, message: "Invalid recovery link." });
    return;
  }
  try {
    const reminder = await prisma.abandonedCartReminder.findUnique({ where: { token } });
    if (!reminder || reminder.expiresAt <= new Date() || !["SCHEDULED", "QUEUED", "SENT"].includes(reminder.status)) {
      if (reminder && reminder.expiresAt <= new Date()) {
        await prisma.abandonedCartReminder.updateMany({
          where: { id: reminder.id, status: { in: ["SCHEDULED", "QUEUED", "SENT"] } },
          data: { status: "EXPIRED" },
        });
      }
      res.status(404).json({ success: false, message: "This cart recovery link has expired or is no longer available." });
      return;
    }
    res.json({ success: true, data: { cartItems: reminder.cartSnapshot } });
  } catch (error) {
    console.error("Unable to restore saved cart", error);
    res.status(500).json({ success: false, message: "Unable to restore this cart." });
  }
});

router.post("/cart-recovery/:token/restore", publicLimiter, async (req: Request, res: Response) => {
  const token = String(req.params.token || "");
  if (!/^[0-9a-f-]{36}$/i.test(token)) {
    res.status(400).json({ success: false, message: "Invalid recovery link." });
    return;
  }
  try {
    const reminder = await prisma.abandonedCartReminder.findUnique({ where: { token } });
    if (!reminder || reminder.expiresAt <= new Date() || !["SCHEDULED", "QUEUED", "SENT"].includes(reminder.status)) {
      res.status(404).json({ success: false, message: "This cart recovery link has expired or is no longer available." });
      return;
    }

    const restored = await prisma.$transaction(async (tx) => {
      const result = await tx.abandonedCartReminder.updateMany({
        where: {
          id: reminder.id,
          status: { in: ["SCHEDULED", "QUEUED", "SENT"] },
          expiresAt: { gt: new Date() },
        },
        data: { status: "RESTORED" },
      });
      if (result.count !== 1) return false;

      if (reminder.emailJobId) {
        await tx.emailJob.updateMany({
          where: {
            id: reminder.emailJobId,
            status: { in: ["PENDING", "PROCESSING"] },
          },
          data: { status: "CANCELLED", lockedAt: null },
        });
      }
      return true;
    });

    if (!restored) {
      res.status(409).json({ success: false, message: "This cart recovery link has already been used." });
      return;
    }
    res.json({ success: true, message: "Your saved cart has been restored." });
  } catch (error) {
    console.error("Unable to mark saved cart as restored", error);
    res.status(500).json({ success: false, message: "Unable to restore this cart." });
  }
});
router.get("/marketing/first-order-offer", async (_req: Request, res: Response) => {
  try {
    const now = new Date();
    const candidates = await prisma.coupon.findMany({
      where: { isActive: true, userEligibility: "FIRST_TIME", scope: "ALL", validFrom: { lte: now }, validUntil: { gte: now } },
      orderBy: { validUntil: "asc" },
      select: { id: true, code: true, description: true, discountType: true, discountValue: true, minOrderValue: true, maxDiscountAmount: true, validUntil: true, usageCount: true, maxUsage: true },
      take: 20,
    });
    const coupon = candidates.find((item) => item.maxUsage === null || item.usageCount < item.maxUsage);
    if (!coupon) {
      res.json({ success: true, data: null });
      return;
    }
    res.json({
      success: true,
      data: {
        id: coupon.id.toString(), code: coupon.code, description: coupon.description,
        discountType: coupon.discountType, discountValue: Number(coupon.discountValue),
        minOrderValue: Number(coupon.minOrderValue),
        maxDiscountAmount: coupon.maxDiscountAmount ? Number(coupon.maxDiscountAmount) : null,
        validUntil: coupon.validUntil,
      },
    });
  } catch (error) {
    console.error("Unable to load first-order offer", error);
    res.status(500).json({ success: false, message: "Unable to load the current offer." });
  }
});

const offerClaimSchema = z.object({ email: emailSchema, couponId: idSchema, consent: z.literal(true) });
router.post("/marketing/first-order-offer/claim", publicLimiter, async (req: Request, res: Response) => {
  const parsed = offerClaimSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Please enter a valid email and consent to receive this offer." });
    return;
  }
  const email = parsed.data.email.toLowerCase();
  try {
    const coupon = await prisma.coupon.findFirst({
      where: { id: BigInt(parsed.data.couponId), isActive: true, userEligibility: "FIRST_TIME", scope: "ALL", validFrom: { lte: new Date() }, validUntil: { gte: new Date() } },
      select: { id: true, code: true, description: true, validUntil: true, maxUsage: true, usageCount: true },
    });
    if (!coupon || (coupon.maxUsage !== null && coupon.usageCount >= coupon.maxUsage)) {
      res.status(409).json({ success: false, message: "This first-order offer is no longer available." });
      return;
    }

    const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (user && (await prisma.order.count({ where: { userId: user.id } })) > 0) {
      res.status(409).json({ success: false, message: "This offer is reserved for first-time customers." });
      return;
    }

    const claim = await prisma.$transaction(async (tx) => {
      const inserted = await tx.$queryRawUnsafe<Array<{ id: bigint }>>(
        'INSERT INTO "first_order_offer_claims" ("email","couponId","couponCode") VALUES ($1,$2,$3) ON CONFLICT ("email","couponId") DO NOTHING RETURNING "id"',
        email, coupon.id, coupon.code,
      );
      const claimId = inserted[0]?.id;
      if (!claimId) return false;
      const link = SITE_URL + "/shop";
      const html = "<h2>Your first-order privilege</h2><p>Use <strong>" + escapeHtml(coupon.code) + "</strong> at checkout. " + escapeHtml(coupon.description || "Offer terms apply.") + "</p><p><a href=\"" + link + "\">Continue shopping at Kankana Silks</a></p><p>Valid until " + coupon.validUntil.toISOString().slice(0, 10) + ".</p>";
      await tx.$executeRawUnsafe(
        'INSERT INTO "email_jobs" ("recipient","subject","html") VALUES ($1,$2,$3)',
        email, "[FIRST_ORDER_OFFER:" + claimId.toString() + "] Your Kankana Silks first-order offer: " + coupon.code, html,
      );
      return true;
    });
    if (!claim) {
      res.status(409).json({ success: false, message: "This offer has already been requested for that email." });
      return;
    }
    res.status(202).json({ success: true, message: "Your offer email has been queued." });
  } catch (error) {
    console.error("Unable to claim first-order offer", error);
    res.status(500).json({ success: false, message: "Unable to send the offer right now." });
  }
});

export default router;