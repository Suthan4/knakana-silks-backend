import { injectable, inject } from "tsyringe";
import { SlugUtil } from "@/shared/utils/index.js";
import { ICategoryRepository } from "../../infrastructure/interface/Icategoryrepository.js";
import { CacheService } from "@/cache/cache.service.js";
import { CategoryCacheKeys, CategoryCacheTTL, CategoryCacheModule } from "../../category.cache.js";
import { revalidateStorefrontCategories } from "@/shared/services/home-revalidation.service.js";
import { S3UploadService } from "@/config/s3-upload.js";

@injectable()
export class CategoryService {
  constructor(
    @inject("ICategoryRepository")
    private categoryRepository: ICategoryRepository,
    @inject(CacheService)
    private cacheService: CacheService,
    @inject("S3UploadService")
    private s3Service: S3UploadService
  ) {}

  // ─────────────────────────────────────────────────────────────────────────────
  // PRIVATE HELPERS
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Builds a slug that is scoped to the parent.
   * Root category  →  "sarees"
   * Child category →  "whats-new-sarees"
   *
   * This guarantees a category named "Sarees" under "What's New" never collides
   * with a root "Sarees" category, because they produce different slugs.
   */
  private async buildScopedSlug(name: string, parentId?: string | null): Promise<string> {
    const base = SlugUtil.generateSlug(name);

    if (!parentId) return base;

    const parent = await this.categoryRepository.findById(BigInt(parentId));
    if (!parent) throw new Error("Parent category not found");

    return `${parent.slug}-${base}`;
  }

  /**
   * Checks that a slug is not already used by another category.
   * Pass `excludeId` when updating so we don't flag the category against itself.
   */
  private async assertSlugUnique(slug: string, excludeId?: bigint): Promise<void> {
    const existing = await this.categoryRepository.findBySlug(slug);
    if (existing && existing.id !== excludeId) {
      throw new Error("Category with this name already exists under the same parent");
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // CREATE
  // ─────────────────────────────────────────────────────────────────────────────

  async createCategory(data: {
    name: string;
    description?: string;
    parentId?: string;
    isRoot?: boolean;
    includeChildren?: boolean;
    metaTitle?: string;
    metaDesc?: string;
    image?: string;
    isActive?: boolean;
    order?: number;
    hasVideoConsultation?: boolean;
    videoPurchasingEnabled?: boolean;
    videoConsultationNote?: string;
  }) {
    let parent = null;
    // 1. If a parentId was provided, validate the parent exists first
    if (data.parentId) {
      parent = await this.categoryRepository.findById(BigInt(data.parentId));
      if (!parent) throw new Error("Parent category not found");
    }

    // 2. Build a parent-scoped slug (e.g. "whats-new-sarees" instead of "sarees")
    const slug = await this.buildScopedSlug(data.name, data.parentId);

    // 3. Ensure the resulting slug is unique (no other category has it)
    await this.assertSlugUnique(slug);

    // 4. Persist
    const category = await this.categoryRepository.create({
      name: data.name,
      slug,
      description: data.description,
      metaTitle: data.metaTitle,
      metaDesc: data.metaDesc,
      image: data.image,
      isActive: data.isActive ?? true,
      isRoot: data.parentId ? false : data.isRoot ?? false,
      order: data.order ?? 0,
      hasVideoConsultation: data.hasVideoConsultation ?? false,
      videoPurchasingEnabled: data.videoPurchasingEnabled ?? false,
      videoConsultationNote: data.videoConsultationNote,
    });

    if (data.parentId) {
      await this.categoryRepository.createPlacement(
        BigInt(data.parentId),
        category.id,
        data.order ?? 0,
        data.includeChildren ?? true
      );
    }

    // 5. Invalidate category cache
    await CategoryCacheModule.onCategoryCreate();
    void revalidateStorefrontCategories();

    return category;
  }

  // ── Link existing category under a parent ──────────────────────────

  async linkCategory(data: {
    parentId: string;
    childId: string;
    order?: number;
    includeChildren?: boolean;
  }) {
    const parentId = BigInt(data.parentId);
    const childId = BigInt(data.childId);

    if (parentId === childId) {
      throw new Error("A category cannot be placed under itself");
    }

    const [parent, child] = await Promise.all([
      this.categoryRepository.findById(parentId),
      this.categoryRepository.findById(childId),
    ]);
    if (!parent) throw new Error("Parent category not found");
    if (!child) throw new Error("Category to link not found");

    const existing = await this.categoryRepository.findPlacement(parentId, childId);
    if (existing) throw new Error("This category is already linked under this parent");

    // Prevent cycles: the chosen parent cannot itself be a descendant of the child being linked
    const wouldCycle = await this.categoryRepository.isAncestor(parentId, childId);
    if (wouldCycle) {
      throw new Error("Cannot link: this would create a circular category hierarchy");
    }

    const placement = await this.categoryRepository.createPlacement(
      parentId,
      childId,
      data.order ?? 0,
      data.includeChildren ?? true
    );

    // Invalidate hierarchy cache
    await CategoryCacheModule.onHierarchyChange();
    void revalidateStorefrontCategories();

    return placement;
  }

  // ── Unlink (remove from one parent only — category itself is untouched) ─

  async unlinkCategory(placementId: string) {
    const placement = await this.categoryRepository.findPlacementById(BigInt(placementId));
    if (!placement) throw new Error("Placement not found");
    await this.categoryRepository.deletePlacement(placement.id);

    // Invalidate hierarchy cache
    await CategoryCacheModule.onHierarchyChange();
    void revalidateStorefrontCategories();
  }

  /**
   * Update a placement's order and/or whether it shows the category's
   * subcategories in this particular branch of the tree.
   */
  async updatePlacement(placementId: string, data: { order?: number; includeChildren?: boolean }) {
    const placement = await this.categoryRepository.findPlacementById(BigInt(placementId));
    if (!placement) throw new Error("Placement not found");
    const result = await this.categoryRepository.updatePlacement(placement.id, data);

    // Invalidate hierarchy cache
    await CategoryCacheModule.onHierarchyChange();
    void revalidateStorefrontCategories();

    return result;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // UPDATE
  // ─────────────────────────────────────────────────────────────────────────────

  async updateCategory(
    id: string,
    data: {
      name?: string;
      description?: string;
      parentId?: string | null;
      metaTitle?: string;
      metaDesc?: string;
      image?: string;
      isActive?: boolean;
      order?: number;
      hasVideoConsultation?: boolean;
      videoPurchasingEnabled?: boolean;
      videoConsultationNote?: string;
    }
  ) {
    const categoryId = BigInt(id);

    // 1. Fetch current state
    const category = await this.categoryRepository.findById(categoryId);
    if (!category) throw new Error("Category not found");

    // Guard: cannot be its own parent
    if (data.parentId && data.parentId === id) {
      throw new Error("Category cannot be its own parent");
    }

    // 2. Determine whether name or parent is changing
    const nameChanging = data.name !== undefined && data.name !== category.name;
    const parentChanging = data.parentId !== undefined;

    let slug = category.slug; // default: keep existing slug

    if (nameChanging || parentChanging) {
      // Resolve the effective name and parentId after the update
      const effectiveName = data.name ?? category.name;
      const effectiveParentId =
        parentChanging
          ? (data.parentId ?? null) // explicitly set (incl. null = move to root)
          : (category.parentId?.toString() ?? null); // unchanged

      // Validate the new parent exists (if any)
      if (effectiveParentId) {
        const parent = await this.categoryRepository.findById(BigInt(effectiveParentId));
        if (!parent) throw new Error("Parent category not found");
      }

      // Build the new scoped slug
      slug = await this.buildScopedSlug(effectiveName, effectiveParentId ?? undefined);

      // Ensure uniqueness, excluding the current category
      await this.assertSlugUnique(slug, categoryId);
    }

    // Capture the old managed object before changing the database reference.
    const previousImageKey = this.s3Service.tryExtractKeyFromUrl(category.image);

    // 3. Persist
    const updated = await this.categoryRepository.update(categoryId, {
      ...data,
      slug,
      parentId:
        data.parentId === null
          ? null
          : data.parentId
          ? BigInt(data.parentId)
          : undefined,
    });

    // 4. Invalidate category cache (both old slug and new slug)
    await CategoryCacheModule.onCategoryUpdate(id, category.slug);
    if (updated.slug !== category.slug) {
      await CategoryCacheModule.onCategoryUpdate(id, updated.slug);
    }
    void revalidateStorefrontCategories();

    const updatedImageKey = this.s3Service.tryExtractKeyFromUrl(updated.image);
    if (previousImageKey && previousImageKey !== updatedImageKey) {
      try {
        await this.s3Service.deleteFiles([previousImageKey]);
      } catch (cleanupError) {
        console.error("Category image cleanup failed after update:", cleanupError);
      }
    }

    return updated;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // DELETE
  // ─────────────────────────────────────────────────────────────────────────────

  async deleteCategory(id: string) {
    const categoryId = BigInt(id);

    const category = await this.categoryRepository.findById(categoryId);

    if (!category) {
      throw new Error("Category not found");
    }

    // Children are stored inside CategoryPlacement
    const childPlacements =
      await this.categoryRepository.findChildPlacements(categoryId);

    if (childPlacements.length > 0) {
      throw new Error(
        "Cannot delete category with subcategories. Remove or unlink the subcategories first."
      );
    }

    const imageKey = this.s3Service.tryExtractKeyFromUrl(category.image);
    await this.categoryRepository.delete(categoryId);

    // The row is gone; the storage service still checks every other DB reference.
    if (imageKey) {
      try {
        await this.s3Service.deleteFiles([imageKey]);
      } catch (cleanupError) {
        console.error("Category image cleanup failed after delete:", cleanupError);
      }
    }

    // Invalidate category cache
    await CategoryCacheModule.onCategoryDelete(id, category.slug);
    void revalidateStorefrontCategories();
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // READ (Cache-Aside Pattern with 10-min / 600s TTL + HIT/MISS Tracking)
  // ─────────────────────────────────────────────────────────────────────────────

  async getCategory(id: string) {
    return this.cacheService.getOrSetWithMeta(
      CategoryCacheKeys.detail(id),
      async () => {
        const category = await this.categoryRepository.findById(BigInt(id));
        if (!category) throw new Error("Category not found");
        return category;
      },
      CategoryCacheTTL.detail
    );
  }

  // Alias for compatibility
  async getCategoryById(id: string) {
    return this.getCategory(id);
  }

  async getCategoryBySlug(slug: string) {
    return this.cacheService.getOrSetWithMeta(
      CategoryCacheKeys.detailBySlug(slug),
      async () => {
        const category = await this.categoryRepository.findBySlug(slug);
        if (!category) throw new Error("Category not found");
        return category;
      },
      CategoryCacheTTL.detail
    );
  }

  /**
   * Get category + all descendant IDs (used by ProductController for nested product queries).
   */
  async getCategoryWithDescendants(slug: string) {
    return this.cacheService.getOrSet(
      CategoryCacheKeys.withDescendants(slug),
      async () => {
        const result = await this.categoryRepository.getCategoryWithDescendants(slug);
        if (!result) throw new Error("Category not found");
        return result;
      },
      CategoryCacheTTL.descendants
    );
  }

  async getCategoryWithDescendantsById(id: string) {
    return this.cacheService.getOrSet(
      CategoryCacheKeys.withDescendantsById(id),
      async () => {
        const result = await this.categoryRepository.getCategoryWithDescendantsById(BigInt(id));
        if (!result) throw new Error("Category not found");
        return result;
      },
      CategoryCacheTTL.descendants
    );
  }

  async getCategoryWithDescendantsAdmin(slug: string) {
    return this.cacheService.getOrSet(
      CategoryCacheKeys.withDescendantsAdmin(slug),
      async () => {
        const result = await this.categoryRepository.getCategoryWithDescendantsAdmin(slug);
        if (!result) throw new Error("Category not found");
        return result;
      },
      CategoryCacheTTL.descendants
    );
  }

  async getCategoryWithDescendantsByIdAdmin(id: string) {
    return this.cacheService.getOrSet(
      CategoryCacheKeys.withDescendantsByIdAdmin(id),
      async () => {
        const result = await this.categoryRepository.getCategoryWithDescendantsByIdAdmin(BigInt(id));
        if (!result) throw new Error("Category not found");
        return result;
      },
      CategoryCacheTTL.descendants
    );
  }

  async getCategories(params: {
    page: number;
    limit: number;
    search?: string;
    isActive?: boolean;
    isRoot?: boolean;
    parentId?: string;
    sortBy?: string;
    sortOrder?: "asc" | "desc";
  }) {
    const cacheKey = CategoryCacheKeys.list(params);

    return this.cacheService.getOrSetWithMeta(
      cacheKey,
      async () => {
        const skip = (params.page - 1) * params.limit;

        const where: any = {};

        if (params.search) {
          where.OR = [
            { name: { contains: params.search, mode: "insensitive" } },
            { description: { contains: params.search, mode: "insensitive" } },
          ];
        }

        if (params.isActive !== undefined) where.isActive = params.isActive;
        if (params.isRoot !== undefined) where.isRoot = params.isRoot;

        const orderBy: any = { [params.sortBy || "name"]: params.sortOrder || "asc" };

        const [categories, total] = await Promise.all([
          this.categoryRepository.findAll({ skip, take: params.limit, where, orderBy }),
          this.categoryRepository.count(where),
        ]);

        return {
          categories,
          pagination: {
            page: params.page,
            limit: params.limit,
            total,
            totalPages: Math.ceil(total / params.limit),
          },
        };
      },
      CategoryCacheTTL.list
    );
  }

  // Alias for compatibility
  async getAllCategories(params: {
    page: number;
    limit: number;
    search?: string;
    isActive?: boolean;
    isRoot?: boolean;
    parentId?: string;
    sortBy?: string;
    sortOrder?: "asc" | "desc";
  }) {
    return this.getCategories(params);
  }

  /** Admin-only hierarchy. Unlike the storefront tree, this includes inactive roots and descendants. */
  async getCategoryTreeAdmin() {
    return this.categoryRepository.findAllWithAdminProductCount({
      skip: 0,
      take: 100,
      where: {
        isRoot: true,
        parentPlacements: { none: {} },
      },
      orderBy: { order: "asc" },
    });
  }

  async getCategoryTree(id?: string) {
    const cacheKey = CategoryCacheKeys.tree(id);

    return this.cacheService.getOrSetWithMeta(
      cacheKey,
      async () => {
        if (id) {
          const tree = await this.categoryRepository.findWithChildren(BigInt(id));
          return tree ? this.pruneHiddenSubtrees(tree) : tree;
        }

        const roots = await this.categoryRepository.findAllWithActiveProductCount({
          skip: 0,
          take: 100,
          where: {
            isActive: true,
            isRoot: true,
            // A root category must not be placed under another category.
            parentPlacements: { none: {} },
          },
          orderBy: { order: "asc" },
        });

        return roots.map((root) => this.pruneHiddenSubtrees(root));
      },
      CategoryCacheTTL.tree
    );
  }

  /**
   * Walks a fetched category tree and, for any placement whose
   * `includeChildren` flag is false, strips that occurrence's nested
   * childPlacements from the response.
   */
  private pruneHiddenSubtrees(node: any): any {
    if (!node?.childPlacements?.length) return node;

    return {
      ...node,
      childPlacements: node.childPlacements.map((placement: any) => {
        if (placement.includeChildren === false) {
          const { child, ...rest } = placement;
          const { childPlacements, ...childWithoutSubtree } = child ?? {};
          return { ...rest, child: childWithoutSubtree };
        }

        return {
          ...placement,
          child: placement.child ? this.pruneHiddenSubtrees(placement.child) : placement.child,
        };
      }),
    };
  }
}