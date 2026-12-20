import { Request, Response } from "express";
import { injectable, inject } from "tsyringe";
import { IPaymentRepository } from "../../infrastructure/interface/Ipaymentrepository.js";
import { IOrderRepository } from "@/modules/order/infrastructure/interface/Iorderrepository.js";
import { OrderStatus, PaymentStatus } from "@/generated/prisma/enums.js";
import { RazorpayService } from "../../application/service/razorpay.service.js";
import { EmailService } from "@/modules/notification/application/service/email.service.js";
import { Decimal } from "@prisma/client/runtime/client";
import { PrismaClient } from "@/generated/prisma/client.js";
import { ReturnStatus } from "@/generated/prisma/enums.js";

@injectable()
export class PaymentWebhookController {
  constructor(
    @inject(RazorpayService) private razorpayService: RazorpayService,
    @inject("IPaymentRepository")
    private paymentRepository: IPaymentRepository,
    @inject("IOrderRepository") private orderRepository: IOrderRepository,
    @inject(EmailService) private emailService: EmailService,
    @inject(PrismaClient) private prisma: PrismaClient
  ) {}

  /**
   * Handle Razorpay webhook
   */
  async handleWebhook(req: Request, res: Response) {
    try {
      const signature = req.headers["x-razorpay-signature"] as string;
      const payload = JSON.stringify(req.body);

      // Verify webhook signature
      const isValid = this.razorpayService.verifyWebhookSignature(
        payload,
        signature
      );

      if (!isValid) {
        res.status(400).json({ success: false, message: "Invalid signature" });
        return;
      }

      const event = req.body.event;
      const payloadData =
        req.body.payload?.payment?.entity ??
        req.body.payload?.refund?.entity;

      if (!payloadData) {
        res.status(400).json({ success: false, message: "Invalid webhook payload" });
        return;
      }

      console.log("Razorpay webhook received:", event);

      switch (event) {
        case "payment.authorized":
          await this.handlePaymentAuthorized(payloadData);
          break;

        case "payment.captured":
          await this.handlePaymentCaptured(payloadData);
          break;

        case "payment.failed":
          await this.handlePaymentFailed(payloadData);
          break;

        case "refund.created":
          await this.handleRefundCreated(payloadData);
          break;

        case "refund.processed":
          await this.handleRefundProcessed(payloadData);
          break;

        default:
          console.log("Unhandled webhook event:", event);
      }

      res.json({ success: true, message: "Webhook processed" });
    } catch (error: any) {
      console.error("Webhook processing failed:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }

  /**
   * Handle payment authorized
   */
  private async handlePaymentAuthorized(data: any) {
    const payment = await this.paymentRepository.findByRazorpayOrderId(
      data.order_id
    );

    if (!payment) {
      console.error("Payment not found for order:", data.order_id);
      return;
    }

    await this.paymentRepository.update(payment.id, {
      razorpayPaymentId: data.id,
      status: PaymentStatus.SUCCESS,
    });

    console.log("Payment authorized:", data.id);
  }

  /**
   * Handle payment captured
   */
  private async handlePaymentCaptured(data: any) {
    const payment = await this.paymentRepository.findByRazorpayPaymentId(
      data.id
    );

    if (!payment) {
      console.error("Payment not found:", data.id);
      return;
    }

    // Persist payment/order state and both notification jobs atomically. A
    // repeated Razorpay webhook will hit the same idempotency keys and cannot
    // create duplicate customer emails.
    await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: PaymentStatus.SUCCESS },
      });

      await tx.order.update({
        where: { id: payment.orderId },
        data: { status: OrderStatus.PROCESSING },
      });

      const order = await tx.order.findUnique({
        where: { id: payment.orderId },
        include: { user: true, items: { include: { product: true } } },
      });

      if (!order) throw new Error(`Order ${payment.orderId.toString()} not found after payment capture`);

      await this.emailService.sendPaymentSuccess({
        email: order.user.email,
        firstName: order.user.firstName,
        orderNumber: order.orderNumber,
        amount: Number(payment.amount),
      }, tx);

      await this.emailService.sendOrderConfirmation({
        email: order.user.email,
        firstName: order.user.firstName,
        orderNumber: order.orderNumber,
        orderTotal: Number(order.total),
        orderItems: order.items.map((item) => ({
          name: item.product.name,
          quantity: item.quantity,
          price: Number(item.price),
        })),
      }, tx);
    });
    console.log("Payment captured:", data.id);
  }

  /**
   * Handle payment failed
   */
  private async handlePaymentFailed(data: any) {
    const payment = await this.paymentRepository.findByRazorpayOrderId(
      data.order_id
    );

    if (!payment) {
      console.error("Payment not found for order:", data.order_id);
      return;
    }

    await this.paymentRepository.update(payment.id, {
      razorpayPaymentId: data.id,
      status: PaymentStatus.FAILED,
    });

    // Optionally update order status
    await this.orderRepository.update(payment.orderId, {
      status: OrderStatus.CANCELLED,
    });

    console.log("Payment failed:", data.id);
  }

  /**
   * Handle refund created. This is not the final settled state.
   */
  private async handleRefundCreated(data: any) {
    const payment = await this.paymentRepository.findByRazorpayPaymentId(
      data.payment_id
    );

    if (!payment) {
      console.error("Payment not found for refund:", data.payment_id);
      return;
    }

    // Do not mark the payment or refund as completed at refund.created.
    // Razorpay can still be processing the refund at this point.
    console.log("Refund created and awaiting processing:", data.id);
  }

  /**
   * Complete the return only after Razorpay confirms refund.processed.
   */
  private async handleRefundProcessed(data: any) {
    const payment = await this.paymentRepository.findByRazorpayPaymentId(
      data.payment_id
    );

    if (!payment) {
      console.error("Payment not found for processed refund:", data.payment_id);
      return;
    }

    await this.paymentRepository.update(payment.id, {
      status: PaymentStatus.REFUNDED,
      refundAmount: new Decimal(Number(data.amount || 0) / 100),
    });

    // Full cancellation refunds can move a previously cancelled order into
    // REFUNDED. Item returns keep the original delivered order status.
    const refundedOrder = await this.orderRepository.findById(payment.orderId);
    if (refundedOrder?.status === OrderStatus.CANCELLED) {
      await this.orderRepository.update(payment.orderId, {
        status: OrderStatus.REFUNDED,
      });
    }

    const matchingReturn = await this.prisma.return.findFirst({
      where: { razorpayRefundId: data.id },
      include: { user: true },
    });

    if (
      matchingReturn &&
      matchingReturn.status === ReturnStatus.REFUND_INITIATED
    ) {
      await this.prisma.return.update({
        where: { id: matchingReturn.id },
        data: { status: ReturnStatus.REFUND_COMPLETED },
      });

      try {
        await this.emailService.sendEmail({
          to: matchingReturn.user.email,
          subject: `Refund Completed - ${matchingReturn.returnNumber}`,
          html: `<p>Your refund for return ${matchingReturn.returnNumber} has been processed.</p><p>Refund amount: ₹${Number(matchingReturn.refundAmount).toFixed(2)}</p>`,
        });
      } catch (emailError) {
        console.error("Refund completion email failed:", emailError);
      }
    }

    console.log("Refund processed by Razorpay:", data.id);
  }
}
