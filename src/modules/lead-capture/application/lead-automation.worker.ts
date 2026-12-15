import { inject, injectable } from "tsyringe";
import { PrismaClient } from "@/generated/prisma/client.js";

const SITE_URL = (process.env.FRONTEND_URL || "https://www.kankanasilks.com").replace(/\/+$/, "");
const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char] ?? char);

@injectable()
export class LeadAutomationWorker {
  private running = false;
  private processing = false;
  private timer?: NodeJS.Timeout;
  private readonly pollIntervalMs = 60_000;
  private readonly batchSize = 50;

  constructor(@inject(PrismaClient) private prisma: PrismaClient) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    console.info("[LEAD_AUTOMATION] Started");
    void this.runLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    while (this.processing) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    console.info("[LEAD_AUTOMATION] Stopped");
  }

  private async runLoop(): Promise<void> {
    if (!this.running) return;
    try {
      if (!this.processing) {
        this.processing = true;
        await this.queueRestockNotifications();
        await this.queueAbandonedCartReminders();
      }
    } catch (error) {
      console.error("[LEAD_AUTOMATION] Poll failed", error);
    } finally {
      this.processing = false;
      if (this.running) {
        this.timer = setTimeout(() => void this.runLoop(), this.pollIntervalMs);
        this.timer.unref();
      }
    }
  }

  private async queueRestockNotifications(): Promise<void> {
    const subscriptions = await this.prisma.productAvailabilitySubscription.findMany({
      where: { status: "ACTIVE" },
      orderBy: { createdAt: "asc" },
      take: this.batchSize,
    });

    for (const subscription of subscriptions) {
      try {
        const stocks = await this.prisma.stock.findMany({
          where: {
            productId: subscription.productId,
            variantId: subscription.variantId,
          },
          select: { quantity: true },
        });
        const availableQuantity = stocks.reduce((sum, stock) => sum + stock.quantity, 0);
        if (availableQuantity < 1) continue;

        const claimed = await this.prisma.productAvailabilitySubscription.updateMany({
          where: { id: subscription.id, status: "ACTIVE" },
          data: { status: "QUEUED" },
        });
        if (claimed.count !== 1) continue;

        const productPath = subscription.categorySlug
          ? "/" + encodeURIComponent(subscription.categorySlug) + "/" + encodeURIComponent(subscription.productSlug)
          : "/products/" + encodeURIComponent(subscription.productSlug);
        const productUrl = SITE_URL + productPath;
        const html = [
          "<h2>It's available again</h2>",
          "<p>The saree you asked us to watch is back in stock.</p>",
          "<p><strong>" + escapeHtml(subscription.productName) + "</strong></p>",
          '<p><a href="' + productUrl + '">View product</a></p>',
          "<p>You received this email because you requested an availability alert.</p>",
        ].join("");

        await this.prisma.$executeRawUnsafe(
          'INSERT INTO "email_jobs" ("recipient", "subject", "html") VALUES ($1, $2, $3)',
          subscription.email,
          "[PRODUCT_AVAILABILITY:" + subscription.id.toString() + "] " + subscription.productName + " is available",
          html,
        );
      } catch (error) {
        console.error("[LEAD_AUTOMATION] Could not queue availability alert", {
          subscriptionId: subscription.id.toString(),
          error,
        });
        await this.prisma.productAvailabilitySubscription.updateMany({
          where: { id: subscription.id, status: "QUEUED" },
          data: { status: "ACTIVE" },
        }).catch(() => undefined);
      }
    }
  }

  private async queueAbandonedCartReminders(): Promise<void> {
    const reminders = await this.prisma.abandonedCartReminder.findMany({
      where: { status: "SCHEDULED", scheduledFor: { lte: new Date() } },
      orderBy: { scheduledFor: "asc" },
      take: this.batchSize,
    });

    for (const reminder of reminders) {
      try {
        if (reminder.expiresAt <= new Date()) {
          await this.prisma.abandonedCartReminder.updateMany({
            where: { id: reminder.id, status: "SCHEDULED" },
            data: { status: "EXPIRED" },
          });
          continue;
        }

        const snapshot = Array.isArray(reminder.cartSnapshot)
          ? (reminder.cartSnapshot as Array<Record<string, unknown>>)
          : [];
        const rows = snapshot.map((item) => {
          const name = escapeHtml(String(item.name || "Silk saree"));
          const variant = item.variantName
            ? "<br><small>" + escapeHtml(String(item.variantName)) + "</small>"
            : "";
          const quantity = Math.max(1, Number(item.quantity) || 1);
          const price = Number(item.price);
          const priceText = Number.isFinite(price) ? "₹" + price.toLocaleString("en-IN") : "";
          return "<li><strong>" + name + "</strong>" + variant + " — Qty " + quantity + (priceText ? " — " + priceText : "") + "</li>";
        }).join("");

        const recoveryUrl = SITE_URL + "/cart/recover?token=" + encodeURIComponent(reminder.token);
        const html = [
          "<h2>Your Kankana Silks cart is saved</h2>",
          "<p>We saved the items you chose. You can return to them whenever you are ready.</p>",
          "<ul>" + rows + "</ul>",
          '<p><a href="' + recoveryUrl + '">Restore my cart</a></p>',
          "<p>This is the one reminder you requested. No discount or stock reservation is implied.</p>",
        ].join("");

        // Claim, create the outbox job, and link it atomically so retries cannot
        // leave orphaned or duplicate email jobs.
        await this.prisma.$transaction(async (tx) => {
          const claimed = await tx.abandonedCartReminder.updateMany({
            where: { id: reminder.id, status: "SCHEDULED" },
            data: { status: "QUEUED" },
          });
          if (claimed.count !== 1) return;

          const inserted = await tx.$queryRawUnsafe<Array<{ id: bigint }>>(
            'INSERT INTO "email_jobs" ("recipient", "subject", "html") VALUES ($1, $2, $3) RETURNING "id"',
            reminder.email,
            "[CART_RECOVERY:" + reminder.token + "] Your saved Kankana Silks cart",
            html,
          );
          if (!inserted[0]?.id) throw new Error("Cart recovery email job was not created.");

          await tx.abandonedCartReminder.update({
            where: { id: reminder.id },
            data: { emailJobId: inserted[0].id },
          });
        });
      } catch (error) {
        console.error("[LEAD_AUTOMATION] Could not queue cart reminder", {
          reminderId: reminder.id.toString(),
          error,
        });
      }
    }
  }
}