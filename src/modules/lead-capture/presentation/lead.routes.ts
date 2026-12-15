import { Router, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { container } from "tsyringe";
import { getPrismaClient } from "@/lib/database/prisma.js";
import { EmailService } from "@/modules/notification/application/service/email.service.js";

const router = Router();
const prisma = getPrismaClient;

const leadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many enquiries. Please try again in a few minutes." },
});

const leadSchema = z.object({
  name: z.string().trim().min(2).max(80),
  phone: z.string().trim().min(8).max(24).regex(/^\+?[0-9\s()-]{8,24}$/),
  email: z.union([z.string().trim().email().max(254), z.literal("")]).optional(),
  interest: z.string().trim().min(2).max(80).default("Personal saree assistance"),
  message: z.string().trim().max(1000).optional().default(""),
  source: z.string().trim().min(1).max(80).default("website"),
  pageUrl: z.string().trim().max(500).optional().default(""),
  consent: z.literal(true),
  website: z.string().max(120).optional().default(""),
});

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char] ?? char);

router.post("/leads", leadLimiter, async (req: Request, res: Response) => {
  const parsed = leadSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ success: false, message: "Please provide valid enquiry details and consent." });
    return;
  }

  const lead = parsed.data;
  // Honeypot submissions are acknowledged but never stored or emailed.
  if (lead.website.trim()) {
    res.status(201).json({ success: true, message: "Your enquiry has been received." });
    return;
  }

  try {
    const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
      INSERT INTO "website_leads"
        ("name", "phone", "email", "interest", "message", "source", "pageUrl", "consent")
      VALUES
        (${lead.name}, ${lead.phone}, ${lead.email || null}, ${lead.interest},
         ${lead.message || null}, ${lead.source}, ${lead.pageUrl || null}, TRUE)
      RETURNING "id"
    `;
    const leadId = rows[0]?.id?.toString();

    // Persist first. Email delivery failure must not discard a valid lead.
    try {
      const emailService = container.resolve(EmailService);
      const adminEmail = process.env.LEADS_NOTIFICATION_EMAIL || "admin@kankanasilks.com";
      await emailService.sendEmail({
        to: adminEmail,
        subject: "New website enquiry — Kankana Silks",
        text: [
          "A new enquiry was submitted on Kankana Silks.",
          `Lead ID: ${leadId ?? "N/A"}`,
          `Name: ${lead.name}`,
          `Phone: ${lead.phone}`,
          `Email: ${lead.email || "Not provided"}`,
          `Interest: ${lead.interest}`,
          `Message: ${lead.message || "Not provided"}`,
          `Source: ${lead.source}`,
          `Page: ${lead.pageUrl || "Not provided"}`,
        ].join("\n"),
        html: `<h2>New website enquiry</h2><p><b>Lead ID:</b> ${escapeHtml(leadId ?? "N/A")}</p><p><b>Name:</b> ${escapeHtml(lead.name)}</p><p><b>Phone:</b> ${escapeHtml(lead.phone)}</p><p><b>Email:</b> ${escapeHtml(lead.email || "Not provided")}</p><p><b>Interest:</b> ${escapeHtml(lead.interest)}</p><p><b>Message:</b> ${escapeHtml(lead.message || "Not provided")}</p><p><b>Source:</b> ${escapeHtml(lead.source)}</p><p><b>Page:</b> ${escapeHtml(lead.pageUrl || "Not provided")}</p>`,
      });
    } catch (emailError) {
      console.error("Lead saved but admin notification email failed", { leadId, error: emailError });
    }

    res.status(201).json({ success: true, message: "Your enquiry has been received.", data: { leadId } });
  } catch (error) {
    console.error("Unable to save website lead", error);
    res.status(500).json({ success: false, message: "We couldn't submit your enquiry. Please try again." });
  }
});

export default router;
