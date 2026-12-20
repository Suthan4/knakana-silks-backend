import { injectable, inject } from "tsyringe";
import { PrismaClient } from "@/generated/prisma/client.js";
import { EmailService } from "./email.service.js";

interface ClaimedEmailJob {
  id: bigint;
  recipient: string;
  subject: string;
  html: string;
  text: string | null;
  attachments: Array<{ filename: string; path?: string; content?: string }> | null;
  attempts: number;
}

@injectable()
export class EmailJobWorker {
  private running = false;
  private timer?: NodeJS.Timeout;
  private processing = false;

  private readonly batchSize = 10;
  private readonly pollIntervalMs = 5_000;
  private readonly maxAttempts = 5;

  constructor(
    @inject(PrismaClient) private prisma: PrismaClient,
    @inject(EmailService) private emailService: EmailService,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    console.info("[EMAIL_WORKER] Started");
    void this.runLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    console.info("[EMAIL_WORKER] Waiting for in-flight email batch to finish");
    while (this.processing) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    console.info("[EMAIL_WORKER] Stopped");
  }

  private async runLoop(): Promise<void> {
    if (!this.running) return;

    try {
      if (!this.processing) {
        this.processing = true;
        await this.processBatch();
      }
    } catch (error) {
      console.error("[EMAIL_WORKER] Batch failed:", error);
    } finally {
      this.processing = false;
      if (this.running) {
        this.timer = setTimeout(() => void this.runLoop(), this.pollIntervalMs);
        this.timer.unref();
      }
    }
  }

  private async claimJobs(): Promise<ClaimedEmailJob[]> {
    // A single PostgreSQL statement atomically claims jobs with SKIP LOCKED.
    // Avoid an interactive Prisma transaction for a single statement: transaction
    // startup can fail with P2028 when the connection pool is under pressure.
    // Jobs that expired after their final claim must become terminal failures.
    // Never reclaim and send them beyond the configured retry budget.
    await this.prisma.$executeRaw`
      UPDATE "email_jobs"
      SET "status" = 'FAILED',
          "locked_at" = NULL,
          "last_error" = COALESCE("last_error", 'Worker lease expired after final attempt')
      WHERE "status" = 'PROCESSING'
        AND "locked_at" < NOW() - INTERVAL '10 minutes'
        AND "attempts" >= ${this.maxAttempts}
    `;
    return this.prisma.$queryRaw<ClaimedEmailJob[]>`
      WITH candidates AS (
        SELECT "id"
        FROM "email_jobs"
        WHERE
          ("status" = 'PENDING' AND "next_attempt_at" <= NOW())
          OR
          ("status" = 'PROCESSING' AND "locked_at" < NOW() - INTERVAL '10 minutes' AND "attempts" < ${this.maxAttempts})
        ORDER BY "created_at" ASC
        LIMIT ${this.batchSize}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "email_jobs" AS jobs
      SET
        "status" = 'PROCESSING',
        "attempts" = jobs."attempts" + 1,
        "locked_at" = NOW()
      FROM candidates
      WHERE jobs."id" = candidates."id"
      RETURNING jobs."id", jobs."recipient", jobs."subject", jobs."html", jobs."text", jobs."attachments", jobs."attempts"
    `;
  }

  private async processBatch(): Promise<void> {
    const jobs = await this.claimJobs();

    for (const job of jobs) {
      try {
        await this.emailService.sendNow({
          to: job.recipient,
          subject: job.subject,
          html: job.html,
          text: job.text ?? undefined,
          attachments: job.attachments ?? undefined,
        });

        const markedSent = await this.prisma.$executeRaw`
          UPDATE "email_jobs"
          SET
            "status" = 'SENT',
            "sent_at" = NOW(),
            "locked_at" = NULL,
            "last_error" = NULL
          WHERE "id" = ${job.id} AND "status" = 'PROCESSING'
        `;
        if (markedSent === 0) continue;

        const availabilityMatch = job.subject.match(/^\[PRODUCT_AVAILABILITY:(\d+)\]/);
        if (availabilityMatch) {
          await this.prisma.productAvailabilitySubscription.updateMany({
            where: { id: BigInt(availabilityMatch[1]), status: "QUEUED" },
            data: { status: "NOTIFIED", notifiedAt: new Date() },
          });
        }

        const cartMatch = job.subject.match(/^\[CART_RECOVERY:([0-9a-f-]{36})\]/i);
        if (cartMatch) {
          await this.prisma.abandonedCartReminder.updateMany({
            where: { token: cartMatch[1], status: "QUEUED" },
            data: { status: "SENT", sentAt: new Date() },
          });
        }

        const offerMatch = job.subject.match(/^\[FIRST_ORDER_OFFER:(\d+)\]/);
        if (offerMatch) {
          await this.prisma.firstOrderOfferClaim.updateMany({
            where: { id: BigInt(offerMatch[1]), status: "QUEUED" },
            data: { status: "SENT", sentAt: new Date() },
          });
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown email delivery error";
        const permanentlyFailed = job.attempts >= this.maxAttempts;
        const retryDelayMs = Math.min(
          60 * 60 * 1000,
          15_000 * 2 ** Math.max(0, job.attempts - 1),
        );
        // Jitter avoids synchronized retry bursts after provider outages.
        const retryJitterMs = Math.floor(Math.random() * Math.min(10_000, retryDelayMs * 0.2));
        const retryAt = new Date(Date.now() + retryDelayMs + retryJitterMs);

        const retryUpdated = await this.prisma.$executeRaw`
          UPDATE "email_jobs"
          SET
            "status" = ${permanentlyFailed ? "FAILED" : "PENDING"},
            "next_attempt_at" = ${retryAt},
            "locked_at" = NULL,
            "last_error" = ${message.slice(0, 2000)}
          WHERE "id" = ${job.id} AND "status" = 'PROCESSING'
        `;
        if (retryUpdated === 0) continue;

        if (permanentlyFailed) {
          const availabilityMatch = job.subject.match(/^\[PRODUCT_AVAILABILITY:(\d+)\]/);
          if (availabilityMatch) {
            await this.prisma.productAvailabilitySubscription.updateMany({
              where: { id: BigInt(availabilityMatch[1]), status: "QUEUED" },
              data: { status: "FAILED" },
            });
          }
          const cartMatch = job.subject.match(/^\[CART_RECOVERY:([0-9a-f-]{36})\]/i);
          if (cartMatch) {
            await this.prisma.abandonedCartReminder.updateMany({
              where: { token: cartMatch[1], status: "QUEUED" },
              data: { status: "FAILED" },
            });
          }

          const offerMatch = job.subject.match(/^\[FIRST_ORDER_OFFER:(\d+)\]/);
          if (offerMatch) {
            await this.prisma.firstOrderOfferClaim.updateMany({
              where: { id: BigInt(offerMatch[1]), status: "QUEUED" },
              data: { status: "FAILED" },
            });
          }
        }

        console.error("[EMAIL_WORKER] Delivery failed", {
          jobId: job.id.toString(),
          recipient: job.recipient,
          attempt: job.attempts,
          permanentlyFailed,
          error: message,
        });
      }
    }
  }
}
