import { Router, type Request, type Response } from "express";
import { authenticate, authorize } from "@/shared/middleware/auth.middleware.js";
import { UserRole } from "@/generated/prisma/enums.js";
import { getPrismaClient } from "@/lib/database/prisma.js";

const router = Router();
const prisma = getPrismaClient;

router.get("/gst-settings/public", async (_req: Request, res: Response) => {
  try {
    const setting = await prisma.gstSetting.findUnique({ where: { id: 1 } });
    res.json({
      success: true,
      data: {
        gstEnabled: setting?.gstEnabled ?? false,
        gstRate: setting ? Number(setting.gstRate) : 5,
      },
    });
  } catch (error) {
    console.error("Unable to read public GST configuration", error);
    res.status(500).json({ success: false, message: "Unable to load checkout tax settings." });
  }
});

router.get(
  "/admin/gst-settings",
  authenticate,
  authorize(UserRole.ADMIN, UserRole.SUPER_ADMIN),
  async (_req: Request, res: Response) => {
    try {
      const setting = await prisma.gstSetting.upsert({
        where: { id: 1 },
        create: { id: 1, gstEnabled: false, gstRate: 5 },
        update: {},
      });
      res.json({ success: true, data: setting });
    } catch (error) {
      console.error("Unable to read GST settings", error);
      res.status(500).json({ success: false, message: "Unable to load GST settings." });
    }
  },
);

router.put(
  "/admin/gst-settings",
  authenticate,
  authorize(UserRole.ADMIN, UserRole.SUPER_ADMIN),
  async (req: Request, res: Response) => {
    const { gstEnabled, gstRate } = req.body ?? {};
    if (typeof gstEnabled !== "boolean") {
      res.status(400).json({ success: false, message: "gstEnabled must be a boolean." });
      return;
    }
    const rate = Number(gstRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      res.status(400).json({ success: false, message: "GST rate must be between 0 and 100." });
      return;
    }
    try {
      const setting = await prisma.gstSetting.upsert({
        where: { id: 1 },
        create: { id: 1, gstEnabled, gstRate: rate },
        update: { gstEnabled, gstRate: rate },
      });
      res.json({ success: true, data: setting });
    } catch (error) {
      console.error("Unable to update GST settings", error);
      res.status(500).json({ success: false, message: "Unable to save GST settings." });
    }
  },
);

export default router;
