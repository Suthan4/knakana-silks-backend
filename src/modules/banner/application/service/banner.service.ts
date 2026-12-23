import { injectable, inject } from "tsyringe";
import { IBannerRepository } from "../../infrastructure/interface/Ibannerrepository.js";
import { Banner } from "@/generated/prisma/client.js";
import { MediaType } from "@/generated/prisma/enums.js";
import { revalidateStorefrontHome } from "@/shared/services/home-revalidation.service.js";
import { CacheModule } from "@/config/cache.module.js";
import { cacheService } from "@/cache/cache.service.js";
import { CacheKeys, CacheTTL } from "@/cache/cache.keys.js";
import { S3UploadService } from "@/config/s3-upload.js";

@injectable()
export class BannerService {
  constructor(
    @inject("IBannerRepository")
    private bannerRepository: IBannerRepository,
    @inject("S3UploadService")
    private s3Service: S3UploadService
  ) {}

  async createBanner(data: {
    title: string;
    type?: MediaType; // NEW
    url: string; // UPDATED: Changed from 'image'
    mobileUrl?: string | null; // NEW: Mobile view image
    key?: string; // NEW
    thumbnailUrl?: string; // NEW
    link?: string;
    text?: string;
    mimeType?: string; // NEW
    fileSize?: number; // NEW
    duration?: number; // NEW
    width?: number; // NEW
    height?: number; // NEW
    isActive?: boolean;
    order?: number;
  }): Promise<Banner> {
    const banner = await this.bannerRepository.create({
      title: data.title,
      type: data.type ?? MediaType.IMAGE,
      url: data.url,
      mobileUrl: data.mobileUrl,
      key: data.key,
      thumbnailUrl: data.thumbnailUrl,
      link: data.link,
      text: data.text,
      mimeType: data.mimeType,
      fileSize: data.fileSize ? BigInt(data.fileSize) : undefined,
      duration: data.duration,
      width: data.width,
      height: data.height,
      isActive: data.isActive ?? true,
      order: data.order ?? 0,
    });

    await CacheModule.home.clearAll();
    await revalidateStorefrontHome();
    return banner;
  }

  async updateBanner(
    id: string,
    data: {
      title?: string;
      type?: MediaType; // NEW
      url?: string; // UPDATED
      mobileUrl?: string | null; // NEW: Mobile view image
      key?: string; // NEW
      thumbnailUrl?: string | null; // NEW
      link?: string | null;
      text?: string | null;
      mimeType?: string; // NEW
      fileSize?: number; // NEW
      duration?: number; // NEW
      width?: number; // NEW
      height?: number; // NEW
      isActive?: boolean;
      order?: number;
    }
  ): Promise<Banner> {
    const bannerId = BigInt(id);

    const banner = await this.bannerRepository.findById(bannerId);
    if (!banner) {
      throw new Error("Banner not found");
    }

    const previousMediaKeys = [
      this.s3Service.tryExtractKeyFromUrl(banner.url),
      this.s3Service.tryExtractKeyFromUrl(banner.mobileUrl),
      this.s3Service.tryExtractKeyFromUrl(banner.thumbnailUrl),
    ].filter((key): key is string => Boolean(key));

    const updateData: any = { ...data };

    // Keep the banner's object key synchronized whenever its desktop URL changes.
    if (data.url !== undefined && data.key === undefined) {
      updateData.key = this.s3Service.tryExtractKeyFromUrl(data.url) ?? null;
    }

    // Convert fileSize to BigInt if provided
    if (data.fileSize !== undefined) {
      updateData.fileSize = BigInt(data.fileSize);
    }

    const updated = await this.bannerRepository.update(bannerId, updateData);

    const currentMediaKeys = new Set([
      this.s3Service.tryExtractKeyFromUrl(updated.url),
      this.s3Service.tryExtractKeyFromUrl(updated.mobileUrl),
      this.s3Service.tryExtractKeyFromUrl(updated.thumbnailUrl),
    ].filter((key): key is string => Boolean(key)));

    const obsoleteMediaKeys = previousMediaKeys.filter((key) => !currentMediaKeys.has(key));
    if (obsoleteMediaKeys.length) {
      try {
        await this.s3Service.deleteFiles(obsoleteMediaKeys);
      } catch (cleanupError) {
        console.error("Banner media cleanup failed after update:", cleanupError);
      }
    }

    await CacheModule.home.clearAll();
    await revalidateStorefrontHome();
    return updated;
  }

  async deleteBanner(id: string): Promise<void> {
    const bannerId = BigInt(id);
    const banner = await this.bannerRepository.findById(bannerId);

    if (!banner) {
      throw new Error("Banner not found");
    }

    const mediaKeys = [
      this.s3Service.tryExtractKeyFromUrl(banner.url),
      this.s3Service.tryExtractKeyFromUrl(banner.mobileUrl),
      this.s3Service.tryExtractKeyFromUrl(banner.thumbnailUrl),
    ].filter((key): key is string => Boolean(key));

    await this.bannerRepository.delete(bannerId);

    if (mediaKeys.length) {
      try {
        await this.s3Service.deleteFiles(mediaKeys);
      } catch (cleanupError) {
        console.error("Banner media cleanup failed after delete:", cleanupError);
      }
    }

    await CacheModule.home.clearAll();
    await revalidateStorefrontHome();
  }

  async getBanner(id: string): Promise<Banner> {
    return cacheService.getOrSet(
      CacheKeys.home.bannerDetail(id),
      async () => {
        const banner = await this.bannerRepository.findById(BigInt(id));
        if (!banner) {
          throw new Error("Banner not found");
        }
        return banner;
      },
      CacheTTL.home.details,
    );
  }

  async getBanners(params: {
    page: number;
    limit: number;
    type?: MediaType; // NEW: Filter by media type
    isActive?: boolean;
    sortBy?: string;
    sortOrder?: "asc" | "desc";
  }) {
    return cacheService.getOrSet(
      CacheKeys.home.bannerList(params),
      async () => {
        const skip = (params.page - 1) * params.limit;
        const where: any = {};

        if (params.isActive !== undefined) {
          where.isActive = params.isActive;
        }
        if (params.type !== undefined) {
          where.type = params.type;
        }

        const orderBy: any = {};
        orderBy[params.sortBy || "order"] = params.sortOrder || "asc";

        const [banners, total] = await Promise.all([
          this.bannerRepository.findAll({
            skip,
            take: params.limit,
            where,
            orderBy,
          }),
          this.bannerRepository.count(where),
        ]);

        return {
          banners,
          pagination: {
            page: params.page,
            limit: params.limit,
            total,
            totalPages: Math.ceil(total / params.limit),
          },
        };
      },
      CacheTTL.home.lists,
    );
  }

  async getActiveBanners(): Promise<Banner[]> {
    const cacheKey = CacheKeys.home.banners();
    const result = await cacheService.getOrSetWithMeta(
      cacheKey,
      () => this.bannerRepository.findActive(),
      CacheTTL.home.banners,
    );

    console.info("[CACHE][BANNERS]", {
      key: cacheKey,
      cache: result.source,
      ttlSeconds: CacheTTL.home.banners,
      count: Array.isArray(result.data) ? result.data.length : 0,
    });

    return result.data;
  }
}
