import { injectable, inject } from "tsyringe";
import { IOrderRepository } from "../../infrastructure/interface/Iorderrepository.js";
import { ICartRepository } from "@/modules/cart/infrastructure/interface/Icartrepository.js";
import { IPaymentRepository } from "@/modules/payment/infrastructure/interface/Ipaymentrepository.js";
import { IAddressRepository } from "@/modules/address/infrastructure/interface/Iaddressrepository.js";
import { IWarehouseRepository } from "@/modules/warehouse/infrastructure/interface/Iwarehouserepository.js";
import { ICouponRepository } from "@/modules/coupon/infrastructure/interface/Icouponrepository.js";
import { IOrderShippingInfoRepository } from "../../infrastructure/interface/Iordershippinginforepository.js";
import { IShipmentRepository } from "@/modules/shipment/infrastructure/interface/Ishipmentrepository.js";
import { RazorpayService } from "@/modules/payment/application/service/razorpay.service.js";
import { EmailService } from "@/modules/notification/application/service/email.service.js";
import { ShippingCalculatorService } from "@/modules/shipment/application/service/shipping.calculator.service.js";
import { ShiprocketService } from "@/modules/shipment/infrastructure/services/shiprocket.service.js";
import { NumberUtil } from "@/shared/utils/index.js";
import {
  OrderStatus,
  PaymentStatus,
  PaymentMethod,
  DiscountType,
  CourierPreference,
} from "@/generated/prisma/enums.js";
import { IUserRepository } from "@/modules/auth/interface/Iuserrepository.js";
import { StockManagementService } from "@/modules/stock/application/stock.management.service.js";
import { getPrismaClient } from "@/lib/database/prisma.js";

interface OrderBreakdown {
  subtotal: number;
  discount: number;
  shippingCost: number;
  cgstAmount: number;
  sgstAmount: number;
  gstAmount: number;
  total: number;
  couponDiscount: number;
  taxableAmount: number;
}

@injectable()
export class OrderService {
  private readonly prisma = getPrismaClient;
  private readonly FREE_SHIPPING_THRESHOLD = 1000;
  private readonly ORDER_CANCELLATION_WINDOW_HOURS = 24;

  constructor(
    @inject("IOrderRepository") private orderRepository: IOrderRepository,
    @inject("ICartRepository") private cartRepository: ICartRepository,
    @inject("IPaymentRepository") private paymentRepository: IPaymentRepository,
    @inject("IAddressRepository") private addressRepository: IAddressRepository,
    @inject("IWarehouseRepository") private warehouseRepository: IWarehouseRepository,
    @inject("IOrderShippingInfoRepository") private orderShippingInfoRepository: IOrderShippingInfoRepository,
    @inject("ICouponRepository") private couponRepository: ICouponRepository,
    @inject("IShipmentRepository") private shipmentRepository: IShipmentRepository,
    @inject("IUserRepository") private userRepository: IUserRepository,
    @inject(RazorpayService) private razorpayService: RazorpayService,
    @inject(EmailService) private emailService: EmailService,
    @inject(ShippingCalculatorService) private shippingCalculatorService: ShippingCalculatorService,
    @inject(ShiprocketService) private shiprocketService: ShiprocketService,
    @inject(StockManagementService) private stockManagementService: StockManagementService
  ) {}

  /**
   * Calculate volumetric weight: (L × B × H) / 5000
   */
  private calculateVolumetricWeight(length: number, breadth: number, height: number): number {
    return (length * breadth * height) / 5000;
  }

  /**
   * Calculate shipping dimensions for order
   */
  private calculateShippingDimensions(items: any[]) {
    let totalWeight = 0;
    let maxLength = 0;
    let maxBreadth = 0;
    let totalHeight = 0;

    for (const item of items) {
      const quantity = item.quantity;

      let weight = 0.5;
      if (item.variant?.weight) {
        weight = Number(item.variant.weight);
      } else if (item.product?.weight) {
        weight = Number(item.product.weight);
      }

      let length = 35, breadth = 25, height = 5;

      if (item.variant) {
        length = item.variant.length ? Number(item.variant.length) : length;
        breadth = item.variant.breadth ? Number(item.variant.breadth) : breadth;
        height = item.variant.height ? Number(item.variant.height) : height;
      } else if (item.product) {
        length = item.product.length ? Number(item.product.length) : length;
        breadth = item.product.breadth ? Number(item.product.breadth) : breadth;
        height = item.product.height ? Number(item.product.height) : height;
      }

      totalWeight += weight * quantity;
      maxLength = Math.max(maxLength, length);
      maxBreadth = Math.max(maxBreadth, breadth);
      totalHeight += height * quantity;
    }

    const volumetricWeight = this.calculateVolumetricWeight(maxLength, maxBreadth, totalHeight);
    const chargeableWeight = Math.max(totalWeight, volumetricWeight);

    return {
      totalWeight: Math.round(totalWeight * 1000) / 1000,
      volumetricWeight: Math.round(volumetricWeight * 1000) / 1000,
      chargeableWeight: Math.round(chargeableWeight * 1000) / 1000,
      length: Math.ceil(maxLength),
      breadth: Math.ceil(maxBreadth),
      height: Math.ceil(totalHeight),
    };
  }

  /**
   * Get default pickup warehouse
   */
  private async getPickupWarehouse() {
    const defaultWarehouses = await this.warehouseRepository.findAll({
      skip: 0,
      take: 1,
      where: { isDefaultPickup: true, isActive: true },
      orderBy: { id: "asc" },
    });

    if (defaultWarehouses.length > 0) {
      return defaultWarehouses[0];
    }

    const activeWarehouses = await this.warehouseRepository.findAll({
      skip: 0,
      take: 1,
      where: { isActive: true },
      orderBy: { id: "asc" },
    });

    if (activeWarehouses.length === 0) {
      throw new Error("No active warehouse found. Please configure a warehouse first.");
    }

    return activeWarehouses[0];
  }

  /**
   * Validate and apply coupon
   */
  private async validateAndApplyCoupon(couponCode: string, userId: string, orderItems: any[]) {
    const coupon = await this.couponRepository.findByCode(couponCode.toUpperCase());
    if (!coupon) throw new Error("Invalid coupon code");
    if (!coupon.isActive) throw new Error("Coupon is not active");

    const now = new Date();
    if (now < coupon.validFrom) throw new Error("Coupon is not yet valid");
    if (now > coupon.validUntil) throw new Error("Coupon has expired");

    if (coupon.maxUsage && coupon.usageCount >= coupon.maxUsage) {
      throw new Error("Coupon usage limit exceeded");
    }

    if (coupon.perUserLimit) {
      const userUsageCount = await this.couponRepository.getUserUsageCount(coupon.id, BigInt(userId));
      if (userUsageCount >= coupon.perUserLimit) {
        throw new Error("You have already used this coupon maximum times");
      }
    }

    const productIds = orderItems.map((item) => item.productId);
    const categoryIds = orderItems
      .filter((item) => item.product?.categoryId)
      .map((item) => item.product.categoryId);

    const scopeValid = await this.couponRepository.isScopeValid(coupon.id, productIds, categoryIds);
    if (!scopeValid) {
      throw new Error("This coupon is not applicable to items in your cart");
    }

    const userIdBigInt = BigInt(userId);
    const isEligible = await this.couponRepository.isUserEligible(coupon.id, userIdBigInt);
    if (!isEligible && coupon.userEligibility !== "ALL") {
      throw new Error("You are not eligible for this coupon");
    }

    let eligibleSubtotal = 0;

    if (coupon.scope === "ALL") {
      eligibleSubtotal = orderItems.reduce((sum, item) => {
        const price = item.variant ? Number(item.variant.price) : Number(item.product.sellingPrice);
        return sum + price * item.quantity;
      }, 0);
    } else if (coupon.scope === "CATEGORY") {
      const couponCategoryIds = coupon.categories.map((c) => c.id);
      eligibleSubtotal = orderItems
        .filter((item) => couponCategoryIds.includes(item.product?.categoryId))
        .reduce((sum, item) => {
          const price = item.variant ? Number(item.variant.price) : Number(item.product.sellingPrice);
          return sum + price * item.quantity;
        }, 0);
    } else if (coupon.scope === "PRODUCT") {
      const couponProductIds = coupon.products.map((p) => p.id);
      eligibleSubtotal = orderItems
        .filter((item) => couponProductIds.includes(item.productId))
        .reduce((sum, item) => {
          const price = item.variant ? Number(item.variant.price) : Number(item.product.sellingPrice);
          return sum + price * item.quantity;
        }, 0);
    }

    if (eligibleSubtotal < Number(coupon.minOrderValue)) {
      throw new Error(`Minimum order value of ₹${coupon.minOrderValue} required`);
    }

    let discount = 0;
    if (coupon.discountType === DiscountType.PERCENTAGE) {
      discount = (eligibleSubtotal * Number(coupon.discountValue)) / 100;
    } else {
      discount = Number(coupon.discountValue);
    }

    if (coupon.maxDiscountAmount) {
      discount = Math.min(discount, Number(coupon.maxDiscountAmount));
    }

    discount = Math.min(discount, eligibleSubtotal);

    return {
      coupon,
      discount: Math.round(discount * 100) / 100,
    };
  }

  /**
   * Calculate order breakdown with GST and coupon
   */
  private async calculateOrderBreakdown(params: {
    subtotal: number;
    couponDiscount: number;
    shippingCost: number;
  }): Promise<OrderBreakdown> {
    const { subtotal, couponDiscount, shippingCost } = params;
    const taxableAmount = Math.max(0, subtotal - couponDiscount + shippingCost);
    // GST is centrally configured and disabled by default. It is deliberately
    // not derived from product/variant records, so one setting applies to every saree.
    const gstSetting = await this.prisma.gstSetting.findUnique({ where: { id: 1 } });
    const gstEnabled = gstSetting?.gstEnabled ?? false;
    const gstRate = gstEnabled ? Number(gstSetting?.gstRate ?? 0) / 100 : 0;
    const gstAmount = Math.round(taxableAmount * gstRate * 100) / 100;
    const cgstAmount = Math.round((gstAmount / 2) * 100) / 100;
    const sgstAmount = Math.round((gstAmount - cgstAmount) * 100) / 100;

    const total = taxableAmount + gstAmount;

    return {
      subtotal,
      discount: couponDiscount,
      shippingCost,
      cgstAmount: Math.round(cgstAmount * 100) / 100,
      sgstAmount: Math.round(sgstAmount * 100) / 100,
      gstAmount: Math.round(gstAmount * 100) / 100,
      total: Math.round(total * 100) / 100,
      couponDiscount,
      taxableAmount: Math.round(taxableAmount * 100) / 100,
    };
  }

  /**
   * ✅ Get order preview with courier options
   */
  async getOrderPreview(
    userId: string,
    data: {
      shippingAddressId: string;
      couponCode?: string;
      items?: Array<{ productId: string; variantId?: string; quantity: number }>;
      selectedCourierCompanyId:number;
    }
  ) {
    const userIdBigInt = BigInt(userId);
    const isBuyNow = !!data.items?.length;

    // Get order items
    let orderItems: any[] = [];
    if (isBuyNow) {
      orderItems = await this.orderRepository.getOrderItemsFromBuyNow(data.items!);
      if (!orderItems || orderItems.length === 0) {
        throw new Error("Buy now items not found");
      }
    } else {
      const cart = await this.cartRepository.getCartWithItems(userIdBigInt);
      if (!cart || cart.items.length === 0) {
        throw new Error("Cart is empty");
      }
      orderItems = cart.items;
    }

    // Validate stock at the same pickup warehouse used for order reservation.
    const stockWarehouse = await this.getPickupWarehouse();
    orderItems = await this.stockManagementService.resolveOrderItems(orderItems);
    await this.stockManagementService.validateStockForOrder(orderItems, stockWarehouse.id);

    // Validate address
    const address = await this.addressRepository.findById(BigInt(data.shippingAddressId));
    if (!address || address.userId !== userIdBigInt) {
      throw new Error("Invalid shipping address");
    }
console.log("orderItems:", JSON.stringify(orderItems, null, 2));

    // Calculate subtotal
    let subtotal = 0;
    for (const item of orderItems) {
      let itemPrice = 0;
      if (item.variant?.sellingPrice) {
        itemPrice = Number(item.variant.sellingPrice);
      } else if (item.variant?.price) {
        itemPrice = Number(item.variant.price);
      } else if (item.product?.sellingPrice) {
        itemPrice = Number(item.product.sellingPrice);
      } else {
        throw new Error("Product price not found");
      }
      subtotal += itemPrice * item.quantity;
    }

    // Coupon calculation
    let couponDiscount = 0;
    let appliedCoupon: any = null;
    let couponError: string | undefined;

    if (data.couponCode) {
      try {
        const couponResult = await this.validateAndApplyCoupon(data.couponCode, userId, orderItems);
        couponDiscount = couponResult.discount;
        appliedCoupon = {
          id: couponResult.coupon.id.toString(),
          code: couponResult.coupon.code,
          description: couponResult.coupon.description,
          discountType: couponResult.coupon.discountType,
          discountValue: Number(couponResult.coupon.discountValue),
          minOrderValue: Number(couponResult.coupon.minOrderValue),
          maxDiscountAmount: couponResult.coupon.maxDiscountAmount
            ? Number(couponResult.coupon.maxDiscountAmount)
            : null,
        };
      } catch (error: any) {
        couponError = error.message;
      }
    }

    // ✅ Get shipping info with all courier options
    const shippingInfo = await this.shippingCalculatorService.calculateCartShipping(
      userId,
      address.pincode,
      data.items
    );

  let shippingCost = Number(shippingInfo.shippingCost ?? 0);
  let selectedCourier = shippingInfo.cheapestCourier;
  
  if (data.selectedCourierCompanyId) {
    const foundCourier = shippingInfo.availableCouriers.find(
      (c: any) => c.courier_company_id === data.selectedCourierCompanyId
    );
    if (foundCourier) {
      selectedCourier = foundCourier;
      shippingCost = foundCourier.freight_charge;
    }
  }
    // ✅ Recalculate breakdown with selected courier's shipping cost
    const breakdown = await this.calculateOrderBreakdown({ subtotal, couponDiscount, shippingCost });

    return {
      breakdown,
      estimatedDelivery: selectedCourier?.estimated_delivery_days 
      ? `${selectedCourier.estimated_delivery_days} days`
      : shippingInfo.estimatedDelivery ?? "3-5 business days",      itemCount: orderItems.length,
      isServiceable: shippingInfo.serviceable,
      shippingInfo: {
        serviceable: shippingInfo.serviceable,
        isFreeShipping: false,
        freeShippingThreshold: shippingInfo.freeShippingThreshold,
        amountNeededForFreeShipping: shippingInfo.amountNeededForFreeShipping,
        chargeableWeight: shippingInfo.chargeableWeight,
        availableCouriers: shippingInfo.availableCouriers, // ✅ All courier options
        cheapestCourier: shippingInfo.cheapestCourier,
        fastestCourier: shippingInfo.fastestCourier,
        selectedCourier
      },
      appliedCoupon,
      couponError,
    };
  }

  /**
   * ✅ STEP 1: Initiate payment (with courier selection)
   */
  async initiatePayment(
    userId: string,
    data: {
      shippingAddressId: string;
      billingAddressId: string;
      couponCode?: string;
      paymentMethod: PaymentMethod;
      items?: Array<{ productId: string; variantId?: string; quantity: number }>;
      courierPreference?: CourierPreference;
      selectedCourierCompanyId?: number;
    }
  ) {
    const userIdBigInt = BigInt(userId);
    const isBuyNow = !!data.items?.length;

    // Get items
    let orderItems: any[] = [];
    if (isBuyNow) {
      orderItems = await this.orderRepository.getOrderItemsFromBuyNow(data.items!);
      if (!orderItems || orderItems.length === 0) {
        throw new Error("Buy now items not found");
      }
    } else {
      const cart = await this.cartRepository.getCartWithItems(userIdBigInt);
      if (!cart || cart.items.length === 0) {
        throw new Error("Cart is empty");
      }
      orderItems = cart.items;
    }

    // Validate stock before creating a payment session. The stock is checked
    // again atomically after payment verification before the order is finalized.
    const stockWarehouse = await this.getPickupWarehouse();
    orderItems = await this.stockManagementService.resolveOrderItems(orderItems);
    await this.stockManagementService.validateStockForOrder(orderItems, stockWarehouse.id);

    // Validate addresses
    const [shippingAddress, billingAddress] = await Promise.all([
      this.addressRepository.findById(BigInt(data.shippingAddressId)),
      this.addressRepository.findById(BigInt(data.billingAddressId)),
    ]);

    if (!shippingAddress || shippingAddress.userId !== userIdBigInt) {
      throw new Error("Invalid shipping address");
    }
    if (!billingAddress || billingAddress.userId !== userIdBigInt) {
      throw new Error("Invalid billing address");
    }

    // Calculate totals
    let subtotal = 0;
    for (const item of orderItems) {
      const price = item.variant
        ? Number(item.variant.price)
        : Number(item.product.sellingPrice);
      subtotal += price * item.quantity;
    }

    // ✅ Get shipping info to validate courier selection
    const shippingInfo = await this.shippingCalculatorService.calculateCartShipping(
      userId,
      shippingAddress.pincode,
      data.items
    );

    let shippingCost = Number(shippingInfo.shippingCost ?? 0);

    // ✅ Validate and adjust shipping cost if custom courier selected
    if (data.selectedCourierCompanyId) {
      const selectedCourier = shippingInfo.availableCouriers.find(
        (c: any) => c.courier_company_id === data.selectedCourierCompanyId
      );
      if (!selectedCourier) {
        throw new Error("Selected courier is not available");
      }
      shippingCost = shippingInfo.isFreeShipping ? 0 : selectedCourier.freight_charge;
    }

    // Apply coupon
    let couponDiscount = 0;
    let couponId: bigint | undefined;
    let appliedCoupon: any = null;

    if (data.couponCode) {
      const couponResult = await this.validateAndApplyCoupon(data.couponCode, userId, orderItems);
      couponDiscount = couponResult.discount;
      couponId = couponResult.coupon.id;
      appliedCoupon = couponResult.coupon;
    }

    const breakdown = await this.calculateOrderBreakdown({ subtotal, couponDiscount, shippingCost });

    if (data.paymentMethod === "COD" && breakdown.total > 2000) {
      throw new Error("COD is available only for orders up to ₹2000");
    }
    const generatedOrderNumber = NumberUtil.generateOrderNumber();

    const isTestEnvironment =
      process.env.NODE_ENV === "qa" ||
      process.env.NODE_ENV === "development";

    const orderNumber = isTestEnvironment
      ? `TEST_${generatedOrderNumber}`
      : generatedOrderNumber;


    // ✅ Create Razorpay payment session with courier info
    const razorpayOrder = await this.razorpayService.createOrder({
      amount: Math.round(breakdown.total * 100),
      currency: "INR",
      receipt: orderNumber,
      notes: {
        userId: userId,
        shippingAddressId: data.shippingAddressId,
        billingAddressId: data.billingAddressId,
        couponCode: appliedCoupon?.code || "",
        couponId: couponId?.toString() || "",
        paymentMethod: data.paymentMethod,
        isBuyNow: isBuyNow.toString(),
        items: isBuyNow ? JSON.stringify(data.items) : "",
        subtotal: breakdown.subtotal.toString(),
        discount: breakdown.couponDiscount.toString(),
        shipping: breakdown.shippingCost.toString(),
        gst: breakdown.gstAmount.toString(),
        total: breakdown.total.toString(),
        // ✅ Store courier selection in payment notes
        courierPreference: data.courierPreference || CourierPreference.CHEAPEST,
        selectedCourierCompanyId: data.selectedCourierCompanyId?.toString() || "",
      },
    });

    console.log(`✅ Payment session created: ${razorpayOrder.id}`);

    return {
      razorpayOrderId: razorpayOrder.id,
      razorpayKeyId: process.env.RAZORPAY_KEY_ID,
      amountInPaise: Math.round(breakdown.total * 100),
      breakdown,
      orderNumber,
    };
  }

  /**
   * ✅ STEP 2: Verify payment and create order with Shiprocket order (NO AWB yet)
   */
  async verifyPayment(params: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  }) {
    // Verify the Razorpay signature before trusting callback data.
    const isValid = this.razorpayService.verifyPaymentSignature(params);
    if (!isValid) {
      throw new Error("Invalid payment signature");
    }

    // Make payment verification idempotent: a repeated callback must never
    // create a second order or deduct inventory a second time.
    const existingPayment = await this.paymentRepository.findByRazorpayPaymentId(
      params.razorpay_payment_id,
    );
    if (existingPayment?.status === PaymentStatus.SUCCESS) {
      const existingOrder = await this.orderRepository.findById(existingPayment.orderId);
      if (existingOrder) return existingOrder;
    }

    // Read the payment metadata to determine the selected payment mode.
    const razorpayOrderDetails = await this.razorpayService.fetchOrder(params.razorpay_order_id);
    const notes = razorpayOrderDetails.notes as any;
    const isCashOnDelivery = notes.paymentMethod === "COD";

    // Online orders may deduct inventory only after Razorpay confirms capture.
    // COD orders are confirmed by order placement and do not have a captured
    // Razorpay payment at this stage.
    const paymentDetails = isCashOnDelivery
      ? null
      : await this.razorpayService.fetchPayment(params.razorpay_payment_id);

    if (
      !isCashOnDelivery &&
      (
        paymentDetails?.order_id !== params.razorpay_order_id ||
        paymentDetails?.status !== "captured"
      )
    ) {
      throw new Error("Payment has not been successfully captured. Inventory was not changed.");
    }

    const expectedAmount = Math.round(Number(notes.total) * 100);
    if (!isCashOnDelivery && Number(paymentDetails?.amount) !== expectedAmount) {
      throw new Error("Captured payment amount does not match the order total. Inventory was not changed.");
    }
    const userId = notes.userId;
    const userIdBigInt = BigInt(userId);
    const isBuyNow = notes.isBuyNow === "true";

    // Re-fetch items
    let cart: any = null;
    let orderItems: any[] = [];

    if (isBuyNow) {
      const buyNowItems = JSON.parse(notes.items);
      orderItems = await this.orderRepository.getOrderItemsFromBuyNow(buyNowItems);
    } else {
      cart = await this.cartRepository.getCartWithItems(userIdBigInt);
      if (!cart || cart.items.length === 0) {
        throw new Error("Cart is empty");
      }
      orderItems = cart.items;
    }

    // Re-validate addresses
    const [shippingAddress, billingAddress] = await Promise.all([
      this.addressRepository.findById(BigInt(notes.shippingAddressId)),
      this.addressRepository.findById(BigInt(notes.billingAddressId)),
    ]);

    if (!shippingAddress || shippingAddress.userId !== userIdBigInt) {
      throw new Error("Invalid shipping address");
    }
    if (!billingAddress || billingAddress.userId !== userIdBigInt) {
      throw new Error("Invalid billing address");
    }

    // Get warehouse and resolve legacy cart rows before order creation/reservation.
    const pickupWarehouse = await this.getPickupWarehouse();
    orderItems = await this.stockManagementService.resolveOrderItems(orderItems);
console.log("pickupWarehouse",pickupWarehouse);

    // Calculate dimensions
    const shippingDimensions = this.calculateShippingDimensions(orderItems);

    // Create address snapshots
    const shippingAddressSnapshot = {
      fullName: shippingAddress.fullName,
      phone: shippingAddress.phone,
      addressLine1: shippingAddress.addressLine1,
      addressLine2: shippingAddress.addressLine2,
      city: shippingAddress.city,
      state: shippingAddress.state,
      pincode: shippingAddress.pincode,
      country: shippingAddress.country,
    };

    const billingAddressSnapshot = {
      fullName: billingAddress.fullName,
      phone: billingAddress.phone,
      addressLine1: billingAddress.addressLine1,
      addressLine2: billingAddress.addressLine2,
      city: billingAddress.city,
      state: billingAddress.state,
      pincode: billingAddress.pincode,
      country: billingAddress.country,
    };

  // ✅ CREATE ORDER FIRST
    const order = await this.orderRepository.create({
      userId: userIdBigInt,
      orderNumber: razorpayOrderDetails.receipt || NumberUtil.generateOrderNumber(),
      status: OrderStatus.PROCESSING,
      subtotal: Number(notes.subtotal),
      discount: Number(notes.discount),
      shippingCost: Number(notes.shipping),
      gstAmount: Number(notes.gst),
      total: Number(notes.total),
      shippingAddressId: BigInt(notes.shippingAddressId),
      billingAddressId: BigInt(notes.billingAddressId),
      shippingAddressSnapshot,
      billingAddressSnapshot,
      couponId: notes.couponId ? BigInt(notes.couponId) : undefined,
    });

    // ✅ RESERVE STOCK (CRITICAL - must happen after order creation)
    try {
    await this.stockManagementService.reserveStockForOrder(
      orderItems,
      pickupWarehouse.id
    );
    console.log(`✅ Stock reserved for order ${order.orderNumber}`);
  } catch (error) {
    console.error("❌ Stock reservation failed:", error);
    // The payment is already captured at this point. Cancel the order and
    // immediately attempt a full refund so an out-of-stock order is not charged.
    await this.orderRepository.update(order.id, {
      status: OrderStatus.CANCELLED,
    });

    try {
      await this.razorpayService.refundPayment(
        params.razorpay_payment_id,
        Math.round(Number(notes.total) * 100),
      );
    } catch (refundError) {
      console.error("❌ Automatic refund failed after stock reservation failure:", refundError);
      throw new Error(
        "Stock changed before order confirmation. Your order was cancelled, but the refund could not be started automatically. Please contact support with your payment ID.",
      );
    }

    throw new Error(
      "Stock changed before order confirmation. Your order was cancelled and a refund has been initiated. Please allow your bank's processing time.",
    );
  }

    // Increment coupon usage
    if (notes.couponId) {
      await this.couponRepository.incrementUsage(BigInt(notes.couponId));
    }

    // ✅ Get courier selection from payment notes
    const courierPreference = notes.courierPreference || CourierPreference.CHEAPEST;
    const selectedCourierCompanyId = notes.selectedCourierCompanyId 
      ? parseInt(notes.selectedCourierCompanyId) 
      : undefined;

    // ✅ Get shipping info to find selected courier details
    const shippingInfo = await this.shippingCalculatorService.calculateCartShipping(
      userId,
      shippingAddress.pincode,
      isBuyNow ? JSON.parse(notes.items) : undefined
    );

    let selectedCourier: any;
    if (selectedCourierCompanyId) {
      selectedCourier = shippingInfo.availableCouriers.find(
        (c: any) => c.courier_company_id === selectedCourierCompanyId
      );
    } else if (courierPreference === CourierPreference.FASTEST) {
      selectedCourier = shippingInfo.fastestCourier;
    } else {
      selectedCourier = shippingInfo.cheapestCourier;
    }
    console.log("selectedCourierCompanyId",selectedCourierCompanyId);

    // ✅ Create shipping info with courier selection
    await this.orderShippingInfoRepository.create({
      orderId: order.id,
      warehouseId: pickupWarehouse.id,
      warehouseName: pickupWarehouse.name,
      warehouseCode: pickupWarehouse.code,
      pickupAddress: pickupWarehouse.address,
      pickupAddressLine2: pickupWarehouse.addressLine2,
      pickupCity: pickupWarehouse.city,
      pickupState: pickupWarehouse.state,
      pickupPincode: pickupWarehouse.pincode,
      pickupCountry: pickupWarehouse.country || "India",
      pickupPhone: pickupWarehouse.phone,
      pickupEmail: pickupWarehouse.email,
      pickupContactPerson: pickupWarehouse.contactPerson,
      totalWeight: shippingDimensions.totalWeight,
      volumetricWeight: shippingDimensions.volumetricWeight,
      chargeableWeight: shippingDimensions.chargeableWeight,
      length: shippingDimensions.length,
      breadth: shippingDimensions.breadth,
      height: shippingDimensions.height,
      selectedCourierCompanyId: selectedCourier.courier_company_id,
      selectedCourierName: selectedCourier.courier_name,
      selectedCourierCharge: selectedCourier.freight_charge,
      selectedCourierEtd: selectedCourier.estimated_delivery_days,
    });

    // Add order items
    for (const item of orderItems) {
      const price = item.variant
        ? Number(item.variant.price)
        : Number(item.product.sellingPrice);

      await this.orderRepository.addItem({
        orderId: order.id,
        productId: item.productId,
        variantId: item.variantId ?? undefined,
        quantity: item.quantity,
        price,
      });
    }

    const user = await this.userRepository.findById(userIdBigInt);
    if (!user) throw new Error("User not found");

    // ─────────────────────────────────────────────────────────────────────────
    // ✅ FIX: Shiprocket payload — sub_total must equal order.total so the
    //    shipping label ORDER TOTAL matches the tax invoice TOTAL exactly.
    //
    //    Root cause of the mismatch:
    //      • Invoice showed  Rs. 1686.51  (subtotal 1500 + shipping 106.20
    //                                      + CGST 40.16 + SGST 40.16)
    //      • Shipping label showed 1500 INR because we were passing
    //        sub_total: Number(order.subtotal)  ← only the product subtotal
    //
    //    Fix: pass sub_total: Number(order.total)  ← the full invoice total.
    //
    //    Additional fixes in this block:
    //      1. billing_* fields now use billingAddress (not shippingAddress).
    //      2. shipping_is_billing respects whether the two address IDs differ.
    //      3. selling_price per line-item uses the same price as the invoice
    //         (variant.price ?? product.sellingPrice) so individual line
    //         amounts are consistent.
    //      4. tax: 0 per line-item — GST is already included in sub_total.
    // ─────────────────────────────────────────────────────────────────────────
    const shiprocketPayload = {
      order_id: String(order.orderNumber),
      order_date: new Date().toISOString(),

      pickup_location: "work", // must match pickup location name in Shiprocket

      // ✅ FIX 1: use billingAddress for billing fields
      billing_customer_name: billingAddress.fullName,
      billing_last_name: user.lastName || ".",
      billing_address: billingAddress.addressLine1,
      billing_address_2: billingAddress.addressLine2 || "",
      billing_city: billingAddress.city,
      billing_pincode: billingAddress.pincode,
      billing_state: billingAddress.state,
      billing_country: billingAddress.country || "India",
      billing_email: user.email,
      billing_phone: billingAddress.phone,

      // ✅ FIX 2: only mark shipping_is_billing when address IDs actually match
      shipping_is_billing: notes.shippingAddressId === notes.billingAddressId,

      shipping_customer_name: shippingAddress.fullName,
      shipping_last_name: user.lastName || ".",
      shipping_address: shippingAddress.addressLine1,
      shipping_address_2: shippingAddress.addressLine2 || "",
      shipping_city: shippingAddress.city,
      shipping_pincode: shippingAddress.pincode,
      shipping_state: shippingAddress.state,
      shipping_country: shippingAddress.country || "India",
      shipping_email: user.email,
      shipping_phone: shippingAddress.phone,

      // ✅ FIX 3: use same price source as invoice
      order_items: orderItems.map((item) => {
        const itemPrice = item.variant
          ? Number(item.variant.price)
          : Number(item.product.sellingPrice);
        return {
          name: item.product.name,
          sku: item.product.sku || String(item.product.id),
          units: item.quantity,
          selling_price: itemPrice,
          discount: 0,
          // ✅ FIX 4: tax 0 per line — GST is captured at order level in sub_total
          tax: 0,
          hsn: item.product.hsnCode ? String(item.product.hsnCode) : "",
        };
      }),

      payment_method: "Prepaid",

      // ✅ KEY FIX: use order.total (not order.subtotal) so the shipping label
      //    ORDER TOTAL = subtotal + shippingCost + CGST + SGST = invoice TOTAL
      sub_total: Number(order.total),

      length: Math.ceil(shippingDimensions.length),
      breadth: Math.ceil(shippingDimensions.breadth),
      height: Math.ceil(shippingDimensions.height),
      weight: Number(shippingDimensions.chargeableWeight),
    };

// ✅ Create Shiprocket order (NO AWB - will be generated later)
const shiprocketOrder = await this.shiprocketService.createOrder(shiprocketPayload);
console.log("✅ Shiprocket createOrder response:", JSON.stringify(shiprocketOrder, null, 2));


    // ✅ Save shipment record (AWB will be added by cron job)
    await this.shipmentRepository.create({
      orderId: order.id,
      shiprocketOrderId: String(shiprocketOrder.order_id),
      shiprocketShipmentId: String(shiprocketOrder.shipment_id),
    });

    // Payment details were fetched and verified as captured before inventory reservation.
    let paymentMethod: PaymentMethod = isCashOnDelivery ? "COD" : "CARD";
    if (paymentDetails?.method === "card") paymentMethod = "CARD";
    else if (paymentDetails?.method === "upi") paymentMethod = "UPI";
    else if (paymentDetails?.method === "netbanking") paymentMethod = "NETBANKING";
    else if (paymentDetails?.method === "wallet") paymentMethod = "WALLET";
    else if (paymentDetails?.method === "emi") paymentMethod = "EMI";
    else if (paymentDetails?.method === "paylater") paymentMethod = "PAYLATER";

    const paymentRecord: any = {
      orderId: order.id,
      razorpayOrderId: params.razorpay_order_id,
      razorpayPaymentId: params.razorpay_payment_id,
      method: paymentMethod,
      status: PaymentStatus.SUCCESS,
      amount: Number(notes.total),
    };

    if (paymentDetails?.method === "card" && paymentDetails.card) {
      paymentRecord.cardNetwork = paymentDetails.card.network || null;
      paymentRecord.cardLast4 = paymentDetails.card.last4 || null;
      paymentRecord.cardType = paymentDetails.card.type || null;
    }

    if (paymentDetails?.method === "upi" && paymentDetails.vpa) {
      paymentRecord.upiId = paymentDetails.vpa;
    }

    if (paymentDetails?.bank) {
      paymentRecord.bankName = paymentDetails.bank;
    }

    if (paymentDetails?.method === "wallet" && paymentDetails.wallet) {
      paymentRecord.walletName = paymentDetails.wallet;
    }

    await this.paymentRepository.create(paymentRecord);

    // Clear cart
    if (!isBuyNow && cart) {
      await this.cartRepository.clearCart(cart.id);
    }

    // An order was just created successfully. Cancel the customer's pending
    // cart recovery reminders so an email cannot arrive after purchase.
    const normalizedCustomerEmail = user.email.trim().toLowerCase();
    const pendingReminders = await this.prisma.abandonedCartReminder.findMany({
      where: {
        email: normalizedCustomerEmail,
        status: { in: ["SCHEDULED", "QUEUED"] },
      },
      select: { id: true, emailJobId: true },
    });
    if (pendingReminders.length > 0) {
      await this.prisma.abandonedCartReminder.updateMany({
        where: {
          id: { in: pendingReminders.map((reminder) => reminder.id) },
          status: { in: ["SCHEDULED", "QUEUED"] },
        },
        data: { status: "CANCELLED" },
      });
      const queuedEmailJobIds = pendingReminders
        .map((reminder) => reminder.emailJobId)
        .filter((id): id is bigint => id !== null);
      if (queuedEmailJobIds.length > 0) {
        await this.prisma.emailJob.updateMany({
          where: { id: { in: queuedEmailJobIds }, status: { in: ["PENDING", "PROCESSING"] } },
          data: { status: "CANCELLED", lockedAt: null },
        });
      }
    }

    // Get complete order
    const completeOrder = await this.orderRepository.findById(order.id);

    console.log(`✅ Order created: ${order.orderNumber} (Shiprocket order created, AWB pending)`);

    // Send email
    try {
      await this.emailService.sendOrderConfirmation({
        email: completeOrder!.user.email,
        firstName: completeOrder!.user.firstName,
        orderNumber: completeOrder!.orderNumber,
        orderTotal: Number(completeOrder!.total),
        orderItems: completeOrder!.items.map((item) => ({
          name: item.product.name,
          quantity: item.quantity,
          price: Number(item.price),
        })),
      });
    } catch (error) {
      console.error("Failed to send order confirmation email:", error);
    }

    return completeOrder;
  }
  async getOrderShippingInfo(orderId: string) {
    const shippingInfo = await this.orderShippingInfoRepository.findByOrderId(
      BigInt(orderId)
    );

    if (!shippingInfo) {
      throw new Error("Shipping info not found for this order");
    }

    return shippingInfo;
  }

   /**
   * ✅ Cancel order (with strict validation) and with stock release
   */
  async cancelOrder(userId: string, orderId: string, reason?: string) {
    const orderBigId = BigInt(orderId);
    const order = await this.orderRepository.findById(orderBigId);

    if (!order) throw new Error("Order not found");
    if (order.userId !== BigInt(userId)) {
      throw new Error("Unauthorized: You can only cancel your own orders");
    }

    // ✅ Status validation
    if (order.status === OrderStatus.CANCELLED) {
      throw new Error("Order is already cancelled");
    }
    if (order.status === OrderStatus.COMPLETED) {
      throw new Error("Completed orders cannot be cancelled");
    }
    if (order.status === OrderStatus.DELIVERED) {
      throw new Error("Delivered orders cannot be cancelled. Please raise a return request instead");
    }
    if (
      order.shipment?.shippedAt ||
      order.status === OrderStatus.SHIPPED ||
      order.status === OrderStatus.OUT_FOR_DELIVERY
    ) {
      throw new Error("Order has been shipped and cannot be cancelled. Please use the return policy after delivery.");
    }

    if (
      order.status !== OrderStatus.PENDING &&
      order.status !== OrderStatus.PROCESSING
    ) {
      throw new Error("This order is no longer eligible for cancellation.");
    }

    // Strictly enforce the published 24-hour cancellation window.
    const orderAge = Date.now() - order.createdAt.getTime();
    const maxCancellationTime =
      this.ORDER_CANCELLATION_WINDOW_HOURS * 60 * 60 * 1000;

    if (orderAge < 0 || orderAge >= maxCancellationTime) {
      throw new Error(
        `Orders can only be cancelled before shipment and within ${this.ORDER_CANCELLATION_WINDOW_HOURS} hours of placement.`
      );
    }

    const pickupWarehouse = await this.getPickupWarehouse();
    const orderItems = order.items;

    // ✅ Cancel in Shiprocket FIRST (if order exists)
    if (order.shipment?.shiprocketOrderId) {
      try {
        await this.shiprocketService.cancelShipment([Number(order.shipment.shiprocketOrderId)]);
        console.log(`✅ Shiprocket cancelled for order: ${order.orderNumber}`);
      } catch (err) {
        console.error("❌ Shiprocket cancellation failed:", err);
        throw new Error("Failed to cancel shipment in Shiprocket. Please try again or contact support.");
      }
    }

    // ✅ Cancel order in DB
    await this.orderRepository.update(order.id, {
      status: OrderStatus.CANCELLED,
    });

    // ✅ Decrement coupon usage
    if (order.couponId) {
      try {
        const coupon = await this.couponRepository.findById(order.couponId);
        if (coupon && coupon.usageCount > 0) {
          await this.couponRepository.update(order.couponId, {
            usageCount: coupon.usageCount - 1,
          });
        }
      } catch (error) {
        console.error("Failed to decrement coupon usage:", error);
      }
    }

      // ✅ RELEASE STOCK (after successful cancellation)
  try {
    await this.stockManagementService.releaseStockForCancelledOrder(
      orderItems,
      pickupWarehouse.id,
      order.orderNumber
    );
    console.log(`✅ Stock released for cancelled order ${order.orderNumber}`);
  } catch (error) {
    console.error("❌ Stock release failed:", error);
    // Don't fail the cancellation, but log for manual intervention
  }

    // ✅ Process refund
    let refundProcessed = false;
    if (order.payment && order.payment.status === PaymentStatus.SUCCESS) {
      try {
        await this.refundPayment(order.payment.id);
        refundProcessed = true;
        console.log(`✅ Refund processed for order: ${order.orderNumber}`);
      } catch (error) {
        console.error("❌ Refund processing failed:", error);
      }
    }

    // ✅ Send cancellation email
    try {
      await this.emailService.sendOrderCancellation({
        email: order.user.email,
        firstName: order.user.firstName,
        orderNumber: order.orderNumber,
        reason: reason || "Customer requested cancellation",
        refundAmount: refundProcessed ? Number(order.total) : 0,
        refundStatus: refundProcessed
          ? "Refund will be processed in 5-7 business days"
          : "Refund pending",
      });
    } catch (error) {
      console.error("Failed to send cancellation email:", error);
    }

    const updatedOrder = await this.orderRepository.findById(order.id);

    return {
      order: updatedOrder,
      refundProcessed,
      message: "Order cancelled successfully",
    };
  }

  /**
   * ✅ Check if order can be cancelled
   */
  async canCancelOrder(userId: string, orderId: string): Promise<{ canCancel: boolean; reason?: string }> {
    const order = await this.orderRepository.findById(BigInt(orderId));

    if (!order) return { canCancel: false, reason: "Order not found" };
    if (order.userId !== BigInt(userId)) {
      return { canCancel: false, reason: "Unauthorized" };
    }

    if (order.status === OrderStatus.CANCELLED) {
      return { canCancel: false, reason: "Order is already cancelled" };
    }
    if (order.status === OrderStatus.COMPLETED) {
      return { canCancel: false, reason: "Completed orders cannot be cancelled" };
    }
    if (order.status === OrderStatus.DELIVERED) {
      return { canCancel: false, reason: "Please raise return request for delivered orders" };
    }
    if (
      order.shipment?.shippedAt ||
      order.status === OrderStatus.SHIPPED ||
      order.status === OrderStatus.OUT_FOR_DELIVERY
    ) {
      return {
        canCancel: false,
        reason: "Order already shipped. Please use the return policy after delivery.",
      };
    }

    if (
      order.status !== OrderStatus.PENDING &&
      order.status !== OrderStatus.PROCESSING
    ) {
      return {
        canCancel: false,
        reason: "This order is no longer eligible for cancellation.",
      };
    }

    // Match cancelOrder(): before shipment and strictly before the 24-hour cutoff.
    const orderAge = Date.now() - order.createdAt.getTime();
    const maxCancellationTime = this.ORDER_CANCELLATION_WINDOW_HOURS * 60 * 60 * 1000;

    if (orderAge < 0 || orderAge >= maxCancellationTime) {
      return {
        canCancel: false,
        reason: `Cancellation window of ${this.ORDER_CANCELLATION_WINDOW_HOURS} hours has passed`,
      };
    }

    return { canCancel: true };
  }



  async getUserOrders(
    userId: string,
    params: {
      page: number;
      limit: number;
      status?: OrderStatus;
      startDate?: string;
      endDate?: string;
      sortBy?: string;
      sortOrder?: "asc" | "desc";
    }
  ) {
    const skip = (params.page - 1) * params.limit;
    const where: any = {};

    if (params.status) {
      where.status = params.status;
    }

    if (params.startDate || params.endDate) {
      where.createdAt = {};
      if (params.startDate) {
        where.createdAt.gte = new Date(params.startDate);
      }
      if (params.endDate) {
        where.createdAt.lte = new Date(params.endDate);
      }
    }

    const orderBy: any = {};
    orderBy[params.sortBy || "createdAt"] = params.sortOrder || "desc";

    const [orders, total] = await Promise.all([
      this.orderRepository.findByUserId(BigInt(userId), {
        skip,
        take: params.limit,
        where,
        orderBy,
      }),
      this.orderRepository.countByUserId(BigInt(userId), where),
    ]);

    return {
      orders,
      pagination: {
        page: params.page,
        limit: params.limit,
        total,
        totalPages: Math.ceil(total / params.limit),
      },
    };
  }

  async getOrder(userId: string, orderId: string) {
    const order = await this.orderRepository.findById(BigInt(orderId));

    if (!order) {
      throw new Error("Order not found");
    }

    if (order.userId !== BigInt(userId)) {
      throw new Error("Unauthorized");
    }

    return order;
  }

  async getOrderByNumber(userId: string, orderNumber: string) {
    const order = await this.orderRepository.findByOrderNumber(orderNumber);

    if (!order) {
      throw new Error("Order not found");
    }

    if (order.userId !== BigInt(userId)) {
      throw new Error("Unauthorized");
    }

    return order;
  }

  async updateOrderStatus(orderId: string, status: OrderStatus) {
    const order = await this.orderRepository.findById(BigInt(orderId));

    if (!order) {
      throw new Error("Order not found");
    }

    if (
      status === OrderStatus.DELIVERED ||
      status === OrderStatus.RETURNED ||
      order.status === OrderStatus.DELIVERED ||
      order.status === OrderStatus.RETURNED ||
      Boolean(order.shipment?.deliveredAt)
    ) {
      throw new Error(
        "Delivered and returned-to-origin statuses are controlled by Shiprocket tracking and cannot be changed manually."
      );
    }

    await this.orderRepository.update(order.id, { status });

    try {
      if (status === OrderStatus.SHIPPED) {
        await this.emailService.sendShippingNotification({
          email: order.user.email,
          firstName: order.user.firstName,
          orderNumber: order.orderNumber,
        });
      }
    } catch (error) {
      console.error("Failed to send status update email:", error);
    }

    return this.orderRepository.findById(order.id);
  }

  async getAllOrders(params: {
    page: number;
    limit: number;
    status?: OrderStatus;
    startDate?: string;
    endDate?: string;
    sortBy?: string;
    sortOrder?: "asc" | "desc";
  }) {
    const skip = (params.page - 1) * params.limit;
    const where: any = {};

    if (params.status) {
      where.status = params.status;
    }

    if (params.startDate || params.endDate) {
      where.createdAt = {};
      if (params.startDate) {
        where.createdAt.gte = new Date(params.startDate);
      }
      if (params.endDate) {
        where.createdAt.lte = new Date(params.endDate);
      }
    }

    const orderBy: any = {};
    orderBy[params.sortBy || "createdAt"] = params.sortOrder || "desc";

    const [orders, total] = await Promise.all([
      this.orderRepository.findAll({
        skip,
        take: params.limit,
        where,
        orderBy,
      }),
      this.orderRepository.count(where),
    ]);

    return {
      orders,
      pagination: {
        page: params.page,
        limit: params.limit,
        total,
        totalPages: Math.ceil(total / params.limit),
      },
    };
  }

  private async refundPayment(paymentId: bigint) {
    const payment = await this.paymentRepository.findById(paymentId);
    if (!payment || payment.status !== PaymentStatus.SUCCESS) return;
    if (!payment.razorpayPaymentId) return;

    try {
      await this.razorpayService.refundPayment(
        payment.razorpayPaymentId,
        Math.round(Number(payment.amount) * 100)
      );

      // Razorpay's refund API acceptance is not proof that the refund settled.
      // PaymentStatus is moved to REFUNDED only by the refund.processed webhook.
    } catch (error) {
      console.error("Refund failed:", error);
      throw new Error("Failed to process refund");
    }
  }
}