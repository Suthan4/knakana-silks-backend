import { injectable, inject } from "tsyringe";
import { IHomeSectionRepository } from "../../infrastructure/interface/Ihomesectionrepository.js";
import { SectionType } from "@/generated/prisma/enums.js";
import type {
  SectionMediaDTO,
  SectionCTADTO,
} from "../dtos/home_section.dtos.js";
import { revalidateStorefrontHome } from "@/shared/services/home-revalidation.service.js";
import { CacheModule } from "@/config/cache.module.js";
import { cacheService } from "@/cache/cache.service.js";
import { CacheKeys, CacheTTL } from "@/cache/cache.keys.js";
import { S3UploadService } from "@/config/s3-upload.js";

@injectable()
export class HomeSectionService {
  constructor(
    @inject("IHomeSectionRepository")
    private homeSectionRepository: IHomeSectionRepository,
    @inject("S3UploadService")
    private s3Service: S3UploadService
  ) {}

  async createHomeSection(data: {
    // Basic Info
    type: SectionType;
    title?: string | null;
    subtitle?: string;
    description?: string;
    customTypeName?: string;

    // Layout & Styling
    backgroundColor?: string;
    textColor?: string;
    layout?: string;
    columns?: number;

    // Display Settings
    isActive?: boolean;
    order?: number;
    limit?: number;
    showTitle?: boolean;
    showSubtitle?: boolean;

    // Relations
    productIds?: string[];
    productLinks?: { productId: string; linkUrl?: string | null; order: number }[];
    categoryIds?: string[];
    media?: SectionMediaDTO[];
    ctaButtons?: SectionCTADTO[];
  }) {
    // Create the section
    const section = await this.homeSectionRepository.create({
      type: data.type,
      title: data.title?.trim() || null,
      subtitle: data.subtitle,
      description: data.description,
      customTypeName: data.customTypeName,
      backgroundColor: data.backgroundColor,
      textColor: data.textColor,
      layout: data.layout || "grid",
      columns: data.columns || 4,
      isActive: data.isActive ?? true,
      order: data.order ?? 0,
      limit: data.limit ?? 8,
      showTitle: data.showTitle ?? true,
      showSubtitle: data.showSubtitle ?? true,
      ...(data.productLinks !== undefined ? { productLinks: data.productLinks } : {}),
    });

    // Add media if provided
    if (data.media && data.media.length > 0) {
      await this.homeSectionRepository.addMedia(section.id, data.media);
    }

    // Add CTA buttons if provided
    if (data.ctaButtons && data.ctaButtons.length > 0) {
      await this.homeSectionRepository.addCTAButtons(
        section.id,
        data.ctaButtons
      );
    }

    // Add products if provided
    if (data.productIds && data.productIds.length > 0) {
      await this.homeSectionRepository.addProducts(
        section.id,
        data.productIds.map((id) => BigInt(id))
      );
    }

    // Add categories if provided
    if (data.categoryIds && data.categoryIds.length > 0) {
      await this.homeSectionRepository.addCategories(
        section.id,
        data.categoryIds.map((id) => BigInt(id))
      );
    }

    const createdSection = await this.homeSectionRepository.findById(section.id);
    await CacheModule.home.clearAll();
    await revalidateStorefrontHome();
    return createdSection;
  }

  async updateHomeSection(
    id: string,
    data: {
      // Basic Info
      type?: SectionType;
      title?: string | null;
      subtitle?: string | null;
      description?: string | null;
      customTypeName?: string | null;

      // Layout & Styling
      backgroundColor?: string | null;
      textColor?: string | null;
      layout?: string;
      columns?: number;

      // Display Settings
      isActive?: boolean;
      order?: number;
      limit?: number;
      showTitle?: boolean;
      showSubtitle?: boolean;

      // Relations
      productIds?: string[];
      categoryIds?: string[];
      media?: SectionMediaDTO[];
      ctaButtons?: SectionCTADTO[];
    }
  ) {
    const sectionId = BigInt(id);

    const section = await this.homeSectionRepository.findById(sectionId);
    if (!section) {
      throw new Error("Home section not found");
    }

    const previousMediaKeys = (section.media || [])
      .flatMap((media: any) => [
        this.s3Service.tryExtractKeyFromUrl(media.url),
        this.s3Service.tryExtractKeyFromUrl(media.mobileUrl),
        this.s3Service.tryExtractKeyFromUrl(media.thumbnailUrl),
      ])
      .filter((key): key is string => Boolean(key));

    // Update basic fields
    const updateData: any = {};
    if (data.type !== undefined) updateData.type = data.type;
    if (data.title !== undefined) updateData.title = data.title;
    if (data.subtitle !== undefined) updateData.subtitle = data.subtitle;
    if (data.description !== undefined)
      updateData.description = data.description;
    if (data.customTypeName !== undefined)
      updateData.customTypeName = data.customTypeName;
    if (data.backgroundColor !== undefined)
      updateData.backgroundColor = data.backgroundColor;
    if (data.textColor !== undefined) updateData.textColor = data.textColor;
    if (data.layout !== undefined) updateData.layout = data.layout;
    if (data.columns !== undefined) updateData.columns = data.columns;
    if (data.isActive !== undefined) updateData.isActive = data.isActive;
    if (data.order !== undefined) updateData.order = data.order;
    if (data.limit !== undefined) updateData.limit = data.limit;
    if (data.showTitle !== undefined) updateData.showTitle = data.showTitle;
    if (data.showSubtitle !== undefined)
      updateData.showSubtitle = data.showSubtitle;

    if (Object.keys(updateData).length > 0) {
      await this.homeSectionRepository.update(sectionId, updateData);
    }

    // Update media if provided
    if (data.media !== undefined) {
      // Remove all existing media
      await this.homeSectionRepository.removeAllMedia(sectionId);
      // Add new media
      if (data.media.length > 0) {
        await this.homeSectionRepository.addMedia(sectionId, data.media);
      }
    }

    // Update CTA buttons if provided
    if (data.ctaButtons !== undefined) {
      // Remove all existing CTAs
      await this.homeSectionRepository.removeAllCTAButtons(sectionId);
      // Add new CTAs
      if (data.ctaButtons.length > 0) {
        await this.homeSectionRepository.addCTAButtons(
          sectionId,
          data.ctaButtons
        );
      }
    }

    // FIXED: Use 'set' operation directly instead of remove + add
    if (data.productIds !== undefined) {
      // Use 'set' to replace all products in one operation
      await this.homeSectionRepository.addProducts(
        sectionId,
        data.productIds.map((id) => BigInt(id))
      );
    }

    // FIXED: Use 'set' operation directly instead of remove + add
    if (data.categoryIds !== undefined) {
      // Use 'set' to replace all categories in one operation
      await this.homeSectionRepository.addCategories(
        sectionId,
        data.categoryIds.map((id) => BigInt(id))
      );
    }

    const updatedSection = await this.homeSectionRepository.findById(sectionId);

    // The new media rows are already persisted. Remove only old objects that
    // have no remaining references anywhere else in the catalog.
    if (data.media !== undefined && previousMediaKeys.length) {
      try {
        await this.s3Service.deleteFiles(previousMediaKeys);
      } catch (cleanupError) {
        console.error("Home section media cleanup failed after update:", cleanupError);
      }
    }

    await CacheModule.home.clearAll();
    await revalidateStorefrontHome();
    return updatedSection;
  }

  async deleteHomeSection(id: string) {
    const sectionId = BigInt(id);
    const section = await this.homeSectionRepository.findById(sectionId);

    if (!section) {
      throw new Error("Home section not found");
    }

    const mediaKeys = (section.media || [])
      .flatMap((media: any) => [
        this.s3Service.tryExtractKeyFromUrl(media.url),
        this.s3Service.tryExtractKeyFromUrl(media.mobileUrl),
        this.s3Service.tryExtractKeyFromUrl(media.thumbnailUrl),
      ])
      .filter((key): key is string => Boolean(key));

    await this.homeSectionRepository.delete(sectionId);

    if (mediaKeys.length) {
      try {
        await this.s3Service.deleteFiles(mediaKeys);
      } catch (cleanupError) {
        console.error("Home section media cleanup failed after delete:", cleanupError);
      }
    }

    await CacheModule.home.clearAll();
    await revalidateStorefrontHome();
  }

  async getHomeSection(id: string) {
    return cacheService.getOrSet(
      CacheKeys.home.sectionDetail(id),
      async () => {
        const section = await this.homeSectionRepository.findById(BigInt(id));
        if (!section) {
          throw new Error("Home section not found");
        }
        return section;
      },
      CacheTTL.home.details,
    );
  }

  async getHomeSections(params: {
    page: number;
    limit: number;
    isActive?: boolean;
    type?: SectionType;
    sortBy?: string;
    sortOrder?: "asc" | "desc";
  }) {
    return cacheService.getOrSet(
      CacheKeys.home.sectionList(params),
      async () => {
        const skip = (params.page - 1) * params.limit;
        const where: any = {};
        if (params.isActive !== undefined) where.isActive = params.isActive;
        if (params.type) where.type = params.type;

        const orderBy: any = {};
        orderBy[params.sortBy || "order"] = params.sortOrder || "asc";

        const [sections, total] = await Promise.all([
          this.homeSectionRepository.findAll({
            skip,
            take: params.limit,
            where,
            orderBy,
          }),
          this.homeSectionRepository.count(where),
        ]);

        return {
          sections,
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

  async getActiveSections() {
    const cacheKey = CacheKeys.home.sections();
    const result = await cacheService.getOrSetWithMeta(
      cacheKey,
      () => this.homeSectionRepository.findActive(),
      CacheTTL.home.sections,
    );

    console.info("[CACHE][HOME_SECTIONS]", {
      key: cacheKey,
      cache: result.source,
      ttlSeconds: CacheTTL.home.sections,
      count: Array.isArray(result.data) ? result.data.length : 0,
    });

    return result.data;
  }
}