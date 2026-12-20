import { injectable, inject } from "tsyringe";
import { IOrderRepository } from "@/modules/order/infrastructure/interface/Iorderrepository.js";
import { IShipmentRepository } from "@/modules/shipment/infrastructure/interface/Ishipmentrepository.js";
import { EmailService } from "@/modules/notification/application/service/email.service.js";
import { OrderStatus, ReturnStatus } from "@/generated/prisma/enums.js";
import { IReturnRepository } from "@/modules/return/infrastructure/interface/Ireturnrepository.js";

/**
 * ✅ Shiprocket Webhook Service
 * Handles automatic status synchronization from Shiprocket to our database
 * 
 * Webhook URL: POST /api/webhooks/delivery-status
 * Configure the Shiprocket webhook security token to match SHIPROCKET_WEBHOOK_SECRET.
 * Shiprocket sends this value in the x-api-key header.
 * 
 * Shiprocket Status → Our OrderStatus mapping:
 * - "SHIPPED" → SHIPPED
 * - "OUT FOR DELIVERY" / "OUT_FOR_DELIVERY" → OUT_FOR_DELIVERY  
 * - "DELIVERED" → DELIVERED (buyer delivery only)
 * - RTO events are stored as provider tracking state, not buyer delivery or cancellation.
 * - Reverse-shipment events update the corresponding Return / ReturnShipment records.
 */

@injectable()
export class ShiprocketWebhookService {
  constructor(
    @inject("IOrderRepository") private orderRepository: IOrderRepository,
    @inject("IShipmentRepository") private shipmentRepository: IShipmentRepository,
    @inject("IReturnRepository") private returnRepository: IReturnRepository,
    @inject(EmailService) private emailService: EmailService
  ) {}

  /**
   * ✅ Process Shiprocket webhook payload
   * 
   * Shiprocket sends webhooks for:
   * - Order Shipped
   * - Out for Delivery
   * - Delivered
   * - RTO (Return to Origin)
   * - Cancelled
   */
  async processWebhook(payload: any) {
    const data = payload ?? {};
    const {
      awb,
      order_id,
      sr_order_id,
      channel_order_id,
      shipment_id,
      current_status,
      current_status_id,
      shipment_status,
      shipment_status_id,
      delivered_date,
      current_timestamp,
      current_location,
      is_return,
      scans,
    } = data;

    // Shiprocket examples may encode AWB as either a string or a number.
    // Normalize both to the string representation stored in our database.
    const awbCode =
      (typeof awb === "string" || typeof awb === "number") &&
      String(awb).trim()
        ? String(awb).trim()
        : "";
    const shipmentId =
      shipment_id !== undefined && shipment_id !== null
        ? String(shipment_id)
        : "";
    const statusText =
      (typeof shipment_status === "string" && shipment_status.trim()
        ? shipment_status
        : current_status) || "";
    const normalizedStatus = String(statusText).trim().toUpperCase();
    const hasShipmentStatusId =
      shipment_status_id !== undefined &&
      shipment_status_id !== null &&
      shipment_status_id !== "";
    const statusId = Number(shipment_status_id);
    const currentStatusId = Number(current_status_id);
    const isReverseEvent =
      is_return === true ||
      is_return === 1 ||
      String(is_return).toLowerCase() === "true" ||
      String(is_return) === "1";

    console.info("Shiprocket delivery event received", {
      awb: awbCode || undefined,
      order_id,
      sr_order_id,
      shipment_id,
      current_status: statusText,
      current_status_id,
      shipment_status_id,
      is_return,
    });

    // Shiprocket's Test Webhook may submit a connectivity payload without a
    // real AWB/order reference. Once the shared token is validated, acknowledge
    // it with 200; there is no shipment to mutate in that case.
    if (!awbCode && !order_id && !sr_order_id && !shipmentId && !channel_order_id) {
      return {
        success: true,
        message: "Webhook endpoint verified; no shipment identifiers were supplied.",
      };
    }

    // Reverse/return shipments must be matched before forward shipments because
    // their status lifecycle is different and must never mark the buyer order
    // as delivered.
    const returnIdentifierFilters: any[] = [];
    if (awbCode) returnIdentifierFilters.push({ awb: awbCode });
    if (shipmentId) {
      returnIdentifierFilters.push({ shiprocketShipmentId: shipmentId });
    }

    if (returnIdentifierFilters.length > 0) {
      const matchingReturns = await this.returnRepository.findAll({
        skip: 0,
        take: 1,
        where: {
          returnShipment: {
            is: { OR: returnIdentifierFilters },
          },
        },
      });

      const returnRequest = matchingReturns[0];
      if (!returnRequest && isReverseEvent) {
        return {
          success: true,
          message: "Reverse shipment event acknowledged; no matching local return was found.",
        };
      }

      if (returnRequest?.returnShipment) {
        const latestScan = Array.isArray(scans) ? scans[0] : undefined;
        const location =
          (typeof current_location === "string" && current_location) ||
          latestScan?.location ||
          undefined;

        await this.returnRepository.updateReturnShipment(
          returnRequest.returnShipment.id,
          {
            status: statusText || returnRequest.returnShipment.status,
            currentLocation: location,
            ...(awbCode && !returnRequest.returnShipment.awb
              ? { awb: awbCode }
              : {}),
          }
        );

        // Shiprocket exposes a separate return lifecycle in current_status_id:
        // 23 Return Pickup Queued, 25 Return In Transit, 26 Return Delivered,
        // 28 Return Pickup Generated, 32 Return Picked Up, 47/48 return OOD/OFD.
        const returnDelivered =
          currentStatusId === 26 ||
          statusId === 26 ||
          statusId === 7 ||
          /RETURN\s+DELIVERED|DELIVERED\s+TO\s+(?:SELLER|WAREHOUSE)/i.test(normalizedStatus) ||
          (isReverseEvent && normalizedStatus === "DELIVERED");
        const returnPickedUp =
          currentStatusId === 32 ||
          statusId === 32 ||
          currentStatusId === 42 ||
          statusId === 42 ||
          /RETURN\s+PICK(?:ED)?\s*UP|PICKED\s*UP/i.test(normalizedStatus);
        const returnInTransit =
          currentStatusId === 25 ||
          statusId === 25 ||
          currentStatusId === 48 ||
          statusId === 48 ||
          (statusId === 18 && isReverseEvent) ||
          /RETURN\s+(?:IN\s*TRANSIT|OUT\s+FOR\s+DELIVERY)|IN\s*TRANSIT/i.test(normalizedStatus);
        const returnPickupScheduled =
          [23, 28, 47].includes(currentStatusId) ||
          [23, 28, 47].includes(statusId) ||
          /RETURN\s+PICKUP\s+(?:QUEUED|GENERATED)|RETURN\s+OUT\s+FOR\s+PICKUP/i.test(normalizedStatus);

        let nextReturnStatus: ReturnStatus | null = null;
        if (returnDelivered) {
          nextReturnStatus = ReturnStatus.RECEIVED;
        } else if (returnPickedUp) {
          nextReturnStatus = ReturnStatus.PICKED_UP;
        } else if (returnInTransit) {
          nextReturnStatus = ReturnStatus.IN_TRANSIT;
        } else if (returnPickupScheduled) {
          nextReturnStatus = ReturnStatus.PICKUP_SCHEDULED;
        }

        const terminalReturnStatuses: ReturnStatus[] = [
          ReturnStatus.RECEIVED,
          ReturnStatus.INSPECTED,
          ReturnStatus.REFUND_INITIATED,
          ReturnStatus.REFUND_COMPLETED,
          ReturnStatus.REJECTED,
          ReturnStatus.CLOSED,
        ];

        if (
          nextReturnStatus &&
          !terminalReturnStatuses.includes(returnRequest.status)
        ) {
          await this.returnRepository.update(returnRequest.id, {
            status: nextReturnStatus,
          });
        }

        return {
          success: true,
          message: "Shiprocket reverse shipment status synchronized.",
          data: {
            returnNumber: returnRequest.returnNumber,
            status: nextReturnStatus ?? returnRequest.status,
            shiprocketStatus: statusText,
          },
        };
      }
    }

    // Forward shipment lookup uses Shiprocket's real identifier columns:
    // shipment_id -> shiprocketShipmentId, sr_order_id -> shiprocketOrderId,
    // and AWB -> awbCode/trackingNumber.
    let shipment = null;

    if (awbCode) {
      shipment = await this.shipmentRepository.findByTrackingNumber(awbCode);
    }

    if (!shipment && shipmentId) {
      shipment = await this.shipmentRepository.findByShiprocketShipmentId(
        shipmentId
      );
    }

    if (
      !shipment &&
      sr_order_id !== undefined &&
      sr_order_id !== null
    ) {
      shipment = await this.shipmentRepository.findByShiprocketOrderId(
        String(sr_order_id)
      );
    }

    // In the Shiprocket create-order request, order_id is populated with our
    // local Order.orderNumber. sr_order_id (handled above) is Shiprocket's
    // internal order ID. Some webhook test payloads also include a literal
    // placeholder in channel_order_id, so never let that mask order_id.
    const orderNumberCandidates = [order_id, channel_order_id]
      .filter(
        (value): value is string | number =>
          (typeof value === "string" || typeof value === "number") &&
          String(value).trim().length > 0 &&
          !/^enter your\b/i.test(String(value).trim())
      )
      .map((value) => String(value).trim());

    for (const orderNumber of new Set(orderNumberCandidates)) {
      if (shipment) break;

      const orderByNumber =
        await this.orderRepository.findByOrderNumber(orderNumber);

      if (orderByNumber) {
        shipment = await this.shipmentRepository.findByOrderId(orderByNumber.id);
      }
    }

    if (!shipment) {
      console.warn("Shiprocket event did not match a local shipment", {
        awb: awbCode || undefined,
        order_id,
        sr_order_id,
        shipment_id,
        channel_order_id,
      });
      return {
        success: true,
        message: "No matching shipment; event acknowledged.",
      };
    }

    const order = await this.orderRepository.findById(shipment.orderId);
    if (!order) {
      throw new Error("Order for Shiprocket shipment was not found.");
    }

    const isRtoDelivered =
      statusId === 10 ||
      currentStatusId === 16 ||
      /RTO\s+DELIVERED|RETURN\s+TO\s+ORIGIN.*DELIVERED/i.test(normalizedStatus);
    const isRto =
      statusId === 9 ||
      statusId === 10 ||
      currentStatusId === 15 ||
      currentStatusId === 16 ||
      /\bRTO\b|RETURN\s+TO\s+ORIGIN/i.test(normalizedStatus);
    const isDelivered =
      statusId === 7 ||
      (!hasShipmentStatusId && normalizedStatus === "DELIVERED");

    // Buyer delivery and RTO delivery are distinct terminal outcomes.
    // RTO Initiated remains a shipment state until the parcel returns.
    let nextOrderStatus: OrderStatus | null = null;
    if (isDelivered) {
      nextOrderStatus = OrderStatus.DELIVERED;
    } else if (isRtoDelivered) {
      nextOrderStatus = OrderStatus.RETURNED;
    } else if (isRto) {
      nextOrderStatus = null;
    } else if (statusId === 17 || /OUT\s+FOR\s+DELIVERY/i.test(normalizedStatus)) {
      nextOrderStatus = OrderStatus.OUT_FOR_DELIVERY;
    } else if (
      statusId === 6 ||
      statusId === 18 ||
      statusId === 42 ||
      /SHIPPED|PICKED\s*UP|IN\s*TRANSIT/i.test(normalizedStatus)
    ) {
      nextOrderStatus = OrderStatus.SHIPPED;
    } else if (
      statusId === 8 ||
      statusId === 45 ||
      /^(CANCELLED|CANCELED)$/i.test(normalizedStatus)
    ) {
      nextOrderStatus = OrderStatus.CANCELLED;
    }

    if (!nextOrderStatus && !isRto) {
      console.info("Ignoring unsupported Shiprocket status", {
        statusText,
        shipment_status_id,
        current_status_id,
      });
    }

    const oldStatus = order.status;
    // Never allow a late provider event to move a delivered order backwards.
    const mayUpdateOrder =
      nextOrderStatus !== null &&
      (oldStatus !== OrderStatus.DELIVERED ||
        nextOrderStatus === OrderStatus.DELIVERED);
    const statusChanged =
      mayUpdateOrder && nextOrderStatus !== oldStatus;

    if (statusChanged && nextOrderStatus) {
      await this.orderRepository.update(order.id, {
        status: nextOrderStatus,
      });
    }

    const shipmentUpdate: {
      awbCode?: string;
      trackingNumber?: string;
      deliveredAt?: Date;
      shiprocketStatus?: string;
      shiprocketStatusId?: number;
      statusUpdatedAt?: Date;
    } = {
      shiprocketStatus: String(statusText || "UNKNOWN"),
      shiprocketStatusId: Number.isFinite(statusId) ? statusId : undefined,
      statusUpdatedAt: new Date(),
    };

    if (awbCode && !shipment.awbCode) {
      shipmentUpdate.awbCode = awbCode;
      shipmentUpdate.trackingNumber = awbCode;
    }

    if (isDelivered && !shipment.deliveredAt) {
      const deliveryTimestamp =
        typeof delivered_date === "string" &&
        delivered_date.trim() &&
        delivered_date.trim().toUpperCase() !== "NA"
          ? delivered_date
          : current_timestamp;

      shipmentUpdate.deliveredAt = this.parseDeliveredDate(deliveryTimestamp);
    }

    await this.shipmentRepository.update(shipment.id, shipmentUpdate);

    // Notify customers once per actual order status transition. RTO Initiated
    // remains a shipment state; RTO Delivered moves the order to RETURNED and
    // never issues an automatic refund.
    if (statusChanged && nextOrderStatus) {
      try {
        switch (nextOrderStatus) {
          case OrderStatus.SHIPPED:
            await this.emailService.sendShippingNotification({
              email: order.user.email,
              firstName: order.user.firstName,
              orderNumber: order.orderNumber,
              trackingNumber: shipment.awbCode ?? (awbCode || undefined),
              courierName: shipment.courierName ?? undefined,
            });
            break;

          case OrderStatus.OUT_FOR_DELIVERY:
            await this.emailService.sendEmail({
              to: order.user.email,
              subject: `Order Out for Delivery - ${order.orderNumber}`,
              idempotencyKey: `order-out-for-delivery:${order.orderNumber}`,
              html: this.getOutForDeliveryEmailTemplate(
                order.user.firstName,
                order.orderNumber,
                shipment.awbCode || awbCode || "N/A"
              ),
            });
            break;

          case OrderStatus.DELIVERED:
            await this.emailService.sendDeliveryConfirmation({
              email: order.user.email,
              firstName: order.user.firstName,
              orderNumber: order.orderNumber,
            });
            break;

          case OrderStatus.CANCELLED:
            await this.emailService.sendEmail({
              to: order.user.email,
              subject: `Order Cancelled - ${order.orderNumber}`,
              idempotencyKey: `order-cancelled:${order.orderNumber}`,
              html: this.getCancellationEmailTemplate(
                order.user.firstName,
                order.orderNumber,
                "Shiprocket reported that the shipment was cancelled."
              ),
            });
            break;

          case OrderStatus.RETURNED:
            await this.emailService.sendEmail({
              to: order.user.email,
              subject: `Order Returned to Warehouse - ${order.orderNumber}`,
              idempotencyKey: `order-returned-to-warehouse:${order.orderNumber}`,
              html: `<p>Hi ${order.user.firstName},</p><p>Your shipment for order ${order.orderNumber} was returned to our warehouse by the courier.</p><p>Our team will review the shipment and contact you about next steps. This status does not mean a refund has been completed.</p>`,
            });
            break;
        }
      } catch (error) {
        console.error("Failed to send Shiprocket status email:", error);
      }
    }

    console.info("Shiprocket status synchronized", {
      orderNumber: order.orderNumber,
      oldStatus,
      newStatus: nextOrderStatus ?? (isRto ? "RTO" : null),
      statusChanged,
    });

    return {
      success: true,
      message: "Shiprocket status synchronized.",
      data: {
        orderNumber: order.orderNumber,
        oldStatus,
        newStatus: nextOrderStatus ?? (isRto ? "RTO" : null),
        shiprocketStatus: statusText,
        deliveredAt:
          isDelivered
            ? (shipmentUpdate.deliveredAt ?? shipment.deliveredAt)
            : undefined,
      },
    };
  }

  private parseDeliveredDate(value: unknown): Date {
    if (typeof value !== "string" || !value.trim() || value.trim().toUpperCase() === "NA") {
      return new Date();
    }

    const raw = value.trim();

    // Shiprocket commonly sends "DD MM YYYY HH:mm:ss" in IST.
    const dmy = raw.match(
      /^(\d{1,2})\s+(\d{1,2})\s+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
    );
    if (dmy) {
      const [, day, month, year, hour = "0", minute = "0", second = "0"] = dmy;
      return new Date(
        Date.UTC(
          Number(year),
          Number(month) - 1,
          Number(day),
          Number(hour),
          Number(minute),
          Number(second)
        ) - 330 * 60 * 1000
      );
    }

    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  }


  /**
   * Email template: Out for Delivery
   */
  private getOutForDeliveryEmailTemplate(
    firstName: string,
    orderNumber: string,
    awb: string
  ): string {
    return `
      <!DOCTYPE html>
      <html>
      <head>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
          .container { max-width: 600px; margin: 0 auto; padding: 20px; }
          .header { background-color: #4F46E5; color: white; padding: 20px; text-align: center; }
          .content { padding: 20px; background-color: #f9fafb; }
          .info-box { background-color: white; padding: 20px; margin: 20px 0; border-radius: 5px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1>🚚 Out for Delivery!</h1>
          </div>
          <div class="content">
            <h2>Hi ${firstName},</h2>
            <p>Great news! Your order is out for delivery and will reach you soon.</p>
            
            <div class="info-box">
              <p><strong>Order Number:</strong> ${orderNumber}</p>
              <p><strong>AWB Code:</strong> ${awb}</p>
            </div>
            
            <p>Please keep your phone handy. The delivery partner will contact you shortly.</p>
          </div>
        </div>
      </body>
      </html>
    `;
  }

  /**
   * Email template: Cancellation (RTO)
   */
  private getCancellationEmailTemplate(
    firstName: string,
    orderNumber: string,
    reason: string
  ): string {
    return `
      <!DOCTYPE html>
      <html>
      <head>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
          .container { max-width: 600px; margin: 0 auto; padding: 20px; }
          .header { background-color: #EF4444; color: white; padding: 20px; text-align: center; }
          .content { padding: 20px; background-color: #f9fafb; }
          .info-box { background-color: white; padding: 20px; margin: 20px 0; border-radius: 5px; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1>Order Cancelled</h1>
          </div>
          <div class="content">
            <h2>Hi ${firstName},</h2>
            <p>Your order has been cancelled.</p>
            
            <div class="info-box">
              <p><strong>Order Number:</strong> ${orderNumber}</p>
              <p><strong>Reason:</strong> ${reason}</p>
            </div>
            
            <p>Refund will be processed within 5-7 business days if payment was already made.</p>
          </div>
        </div>
      </body>
      </html>
    `;
  }
}