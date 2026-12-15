import { Router, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { getPrismaClient } from "@/lib/database/prisma.js";

const router = Router();
const prisma = getPrismaClient;

const publicLeadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many requests. Please wait and try again." },
});

const idSchema = z.string().regex(/^[1-9]\d{0,17}$/);
const emailSchema = z.string().trim().email().max(254);
const phoneSchema = z.string().trim().regex(/^\+?[0-9\s()-]{8,24}$/).max(24);

const leadSchema = z.object({
  name: z.string().trim().min(2).max(80),
  phone: phoneSchema,
  email: z.union([emailSchema, z.literal("")]).optional(),
  interest: z.string().trim().min(2).max(80).default("Personal saree assistance"),
  message: z.string().trim().max(1000).optional().default(""),
  source: z.string().trim().min(1).max(80).default("website"),
  pageUrl: z.string().trim().max(500).optional().default(""),
  consent: z.literal(true),
  website: z.string().max(120).optional().default(""),
  leadType: z.enum(["GENERAL", "PRODUCT_ASSISTANCE", "FIRST_ORDER"]).default("GENERAL"),
  productId: idSchema.optional(),
  variantId: idSchema.optional(),
  productSlug: z.string().trim().max(180).optional(),
  productName: z.string().trim().max(180).optional(),
});

const availabilitySchema = z.object({
  productId: idSchema,
  variantId: idSchema.optional(),
  productSlug: z.string().trim().max(180).optional(),
  email: emailSchema,
  phone: phoneSchema.optional(),
  consent: z.literal(true),
  source: z.string().trim().max(80).default("product_page"),
});

const cartItemSchema = z.object({
  productId: idSchema,
  variantId: idSchema.optional(),
  name: z.string().trim().min(1).max(180),
  slug: z.string().trim().max(180).optional(),
  variantLabel: z.string().trim().max(120).optional(),
  quantity: z.number().int().min(1).max(20),
  unitPrice: z.number().finite().min(0).max(10000000),
  imageUrl: z.string().url().max(1000).optional(),
});

const abandonedCartSchema = z.object({
  email: emailSchema,
  name: z.string().trim().max(80).optional(),
  items: z.array(cartItemSchema).min(1).max(20),
  consent: z.literal(true),
  source: z.string().trim().max(80).default("mini_cart"),
});

const cancelReminderSchema = z.object({ token: z.string().uuid() });

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char] ?? char);

function queueEmail(tx: typeof prisma, recipient: string, subject: string, html: string, sendAt = new Date()) {
  return tx.$executeRaw`
    INSERT INTO "email_jobs" ("recipient", "subject", "html", "next_attempt_at")
    VALUES (${recipient}, ${subject}, ${html}, ${sendAt})
  `;
}

// General and product-specific enquiries. The lead is committed before the
// notification job is queued, so transient SES failures cannot lose the lead.
router.post("/leads", publicLeadLimiter, async (req: Request, res: Response) => {
  const parsed = leadSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Please provide valid enquiry details and consent." });
    return;
  }

  const lead = parsed.data;
  if (lead.website?.trim()) {
    res.status(201).json({ success: true, message: "Your enquiry has been received." });
    return;
  }

  try {
    const productId = lead.productId ? BigInt(lead.productId) : null;
    const variantId = lead.variantId ? BigInt(lead.variantId) : null;
    if (productId) {
      const product = await prisma.product.findUnique({
        where: { id: productId },
        select: { id: true, name: true, slug: true, category: { select: { slug: true } } },
      });
      if (!product) {
        res.status(404).json({ success: false, message: "This product is no longer available." });
        return;
      }
      if (variantId) {
        const variant = await prisma.productVariant.findFirst({ where: { id: variantId, productId }, select: { id: true } });
        if (!variant) {
          res.status(400).json({ success: false, message: "The selected product option is invalid." });
          return;
        }
      }
    }

    const adminEmail = process.env.LEADS_NOTIFICATION_EMAIL || "admin@kankanasilks.com";
    const [saved] = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
        INSERT INTO "website_leads"
          ("name", "phone", "email", "interest", "message", "source", "pageUrl", "consent",
           "leadType", "productId", "variantId", "productSlug", "productName")
        VALUES
          (${lead.name}, ${lead.phone.replace(/[\s()-]/g, "")}, ${lead.email || null},
           ${lead.interest}, ${lead.message || null}, ${lead.source}, ${lead.pageUrl || null},
           TRUE, ${lead.leadType}, ${productId}, ${variantId},
           ${lead.productSlug || null}, ${lead.productName || null})
        RETURNING "id"
      `;
      const leadId = rows[0]?.id?.toString() ?? "N/A";
      const html = `<h2>New Kankana Silks enquiry</h2><p><b>Lead ID:</b> ${escapeHtml(leadId)}</p><p><b>Name:</b> ${escapeHtml(lead.name)}</p><p><b>Phone:</b> ${escapeHtml(lead.phone)}</p><p><b>Email:</b> ${escapeHtml(lead.email || "Not provided")}</p><p><b>Interest:</b> ${escapeHtml(lead.interest)}</p><p><b>Message:</b> ${escapeHtml(lead.message || "Not provided")}</p><p><b>Product:</b> ${escapeHtml(lead.productName || "Not specified")}</p><p><b>Source:</b> ${escapeHtml(lead.source)}</p><p><b>Page:</b> ${escapeHtml(lead.pageUrl || "Not provided")}</p>`;
      await tx.$executeRaw`
        INSERT INTO "email_jobs" ("recipient", "subject", "html")
        VALUES (${adminEmail}, ${"New website enquiry — Kankana Silks"}, ${html})
      `;
      return [{ id: leadId }];
    });

    res.status(201).json({ success: true, message: "Your enquiry has been received.", data: { leadId: saved.id } });
  } catch (error) {
    console.error("Unable to persist website lead", error);
    res.status(500).json({ success: false, message: "We couldn't submit your enquiry. Please try again." });
  }
});

// Anonymous product availability alert subscriptions. Email is required because
// the existing back-in-stock notification channel is transactional email.
router.post("/product-availability-alerts", publicLeadLimiter, async (req: Request, res: Response) => {
  const parsed = availabilitySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Please enter a valid email address and accept the alert consent." });
    return;
  }
  const data = parsed.data;
  try {
    const productId = BigInt(data.productId);
    const variantId = data.variantId ? BigInt(data.variantId) : null;
    const product = await prisma.product.findUnique({
      where: { id: productId },
      select: { id: true, name: true, slug: true, isActive: true },
    });
    if (!product || !product.isActive) {
      res.status(404).json({ success: false, message: "This product is no longer available." });
      return;
    }
    if (variantId) {
      const variant = await prisma.productVariant.findFirst({
        where: { id: variantId, productId },
        select: { id: true },
      });
      if (!variant) {
        res.status(400).json({ success: false, message: "The selected product option is invalid." });
        return;
      }
    }

    const existing = await prisma.productAvailabilitySubscription.findFirst({
      where: { productId, variantId, email: data.email.toLowerCase(), status: "ACTIVE" },
      select: { id: true },
    });
    if (existing) {
      res.status(200).json({ success: true, message: "You're already on the availability alert list for this item." });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.productAvailabilitySubscription.create({
        data: {
          productId,
          variantId,
          productName: product.name,
          productSlug: product.slug,
          email: data.email.toLowerCase(),
          phone: data.phone?.replace(/[\s()-]/g, "") || null,
          consent: true,
          status: "ACTIVE",
        },
      });
      await tx.$executeRaw`
        INSERT INTO "website_leads"
          ("name", "phone", "email", "interest", "source", "pageUrl", "consent",
           "leadType", "productId", "variantId", "productSlug", "productName")
        VALUES
          (${"Availability alert"}, ${data.phone?.replace(/[\s()-]/g, "") || null},
           ${data.email.toLowerCase()}, ${"Notify me when available"}, ${data.source},
           ${"https://www.kankanasilks.com/" + product.slug}, TRUE,
           ${"PRODUCT_AVAILABILITY"}, ${productId}, ${variantId}, ${product.slug}, ${product.name})
      `;
    });

    res.status(201).json({ success: true, message: "You're on the list. We'll email you when this saree is available." });
  } catch (error) {
    console.error("Unable to subscribe to product availability", error);
    res.status(500).json({ success: false, message: "Unable to save your alert right now. Please try again." });
  }
});

// Cart reminder is a clear opt-in. It schedules the existing email outbox for
// one hour later; checkout completion or explicit cancellation suppresses it.
router.post("/abandoned-cart-reminders", publicLeadLimiter, async (req: Request, res: Response) => {
  const parsed = abandonedCartSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Please provide a valid email, cart and consent." });
    return;
  }
  const data = parsed.data;
  const token = randomUUID();
  const delayMinutes = Math.min(180, Math.max(15, Number(process.env.ABANDONED_CART_DELAY_MINUTES) || 60));
  const scheduledFor = new Date(Date.now() + delayMinutes * 60 * 1000);
  try {
    await prisma.$transaction(async (tx) => {
      const reminder = await tx.abandonedCartReminder.create({
        data: {
          token,
          email: data.email.toLowerCase(),
          name: data.name || null,
          cartSnapshot: data.items,
          status: "SCHEDULED",
          scheduledFor,
        },
      });
      const itemRows = data.items.map((item) =>
        `<li><b>${escapeHtml(item.name)}</b>${item.variantLabel ? ` — ${escapeHtml(item.variantLabel)}` : ""} × ${item.quantity} — ₹${item.unitPrice.toLocaleString("en-IN")}</li>`
      ).join("");
      const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#30252a"><p>Hello ${escapeHtml(data.name || "there")},</p><h2>Your Kankana Silks bag is saved</h2><p>You asked us to send a reminder about the items you were considering:</p><ul>${itemRows}</ul><p>Browse your saved selections and continue whenever you're ready.</p><p><a href="https://www.kankanasilks.com/cart" style="display:inline-block;padding:12px 20px;background:#5b2433;color:#fff;text-decoration:none;border-radius:24px">Return to your bag</a></p><p style="font-size:12px;color:#777">You requested this reminder on KankanaSilks.com. No purchase is required.</p></div>`;
      const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
        INSERT INTO "email_jobs" ("recipient", "subject", "html", "next_attempt_at")
        VALUES (${data.email.toLowerCase()}, ${"[CART_RECOVERY:" + token + "] Your Kankana Silks bag is waiting"}, ${html}, ${scheduledFor})
        RETURNING "id"
      `;
      if (rows[0]?.id) {
        await tx.abandonedCartReminder.update({
          where: { id: reminder.id },
          data: { emailJobId: rows[0].id },
        });
      }
    });
    res.status(201).json({ success: true, message: "Your cart reminder is scheduled.", data: { token, scheduledFor: scheduledFor.toISOString() } });
  } catch (error) {
    console.error("Unable to schedule cart reminder", error);
    res.status(500).json({ success: false, message: "Unable to schedule your reminder right now." });
  }
});

router.delete("/abandoned-cart-reminders", publicLeadLimiter, async (req: Request, res: Response) => {
  const parsed = cancelReminderSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "A valid reminder token is required." });
    return;
  }
  try {
    const reminder = await prisma.abandonedCartReminder.findUnique({ where: { token: parsed.data.token } });
    if (!reminder || reminder.status !== "SCHEDULED") {
      res.json({ success: true, message: "No pending reminder was found." });
      return;
    }
    await prisma.$transaction(async (tx) => {
      await tx.abandonedCartReminder.updateMany({
        where: { id: reminder.id, status: "SCHEDULED" },
        data: { status: "CANCELLED" },
      });
      if (reminder.emailJobId) {
        await tx.$executeRaw`
          UPDATE "email_jobs"
          SET "status" = 'CANCELLED', "locked_at" = NULL
          WHERE "id" = ${reminder.emailJobId} AND "status" = 'PENDING'
        `;
      }
    });
    res.json({ success: true, message: "Pending reminder cancelled." });
  } catch (error) {
    console.error("Unable to cancel cart reminder", error);
    res.status(500).json({ success: false, message: "Unable to cancel your reminder." });
  }
});

export default router;
