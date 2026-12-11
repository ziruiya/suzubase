import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Header, HttpCode,
  Injectable, NotFoundException, Param, Put, Req, StreamableFile, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { createHash, randomUUID } from 'node:crypto';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import {
  and, eq, getTenantBranding, tenantBrandingAssets, tenantMembers, tenants,
  withTenantTransaction, type TenantContext, type TenantTransaction,
} from '@suzubase/db';
import { z } from 'zod';
import { AuthenticatedTenant, SessionGuard } from './identity';
import { localAttachmentStorage, type StorageAdapter } from './storage';

const storageInstance: StorageAdapter = localAttachmentStorage();
function fileStorage(): StorageAdapter { return storageInstance; }
import { writeTenantAudit } from './tenant-audit';
import { identifier, parseInput } from './validation';

// B2-C item 1 (X-S4 tenant branding): a tenant administrator may upload
// a logo and a login background and set the logo's link target. Only
// raster images are accepted (PNG / JPEG / WebP) -- SVG is scriptable
// markup, never an image, and is rejected by content sniffing (the
// declared Content-Type is never trusted). The public side serves the
// assets without authentication so the login page can render them; the
// product's own brand stays untouched on the about/version surfaces.

export const BRANDING_LIMITS = {
  logo: { maxBytes: 2 * 1024 * 1024, maxWidth: 2048, maxHeight: 2048 },
  background: { maxBytes: 5 * 1024 * 1024, maxWidth: 4096, maxHeight: 4096 },
} as const;
export type BrandingKind = keyof typeof BRANDING_LIMITS;

// Storage keys keep the attachment shape (uuid/uuid/uuid/version) with
// version segment 3 reserved for branding, so the namespaces can never
// collide with app files (1) or space files (2).
const BRANDING_KEY_NAMESPACE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export function brandingKey(tenantId: string, assetId: string) {
  return [tenantId, BRANDING_KEY_NAMESPACE, assetId, 3].join('/').toLowerCase();
}

interface SniffedImage { contentType: 'image/png' | 'image/jpeg' | 'image/webp'; width: number; height: number }

function webpDimensions(buffer: Buffer): { width: number; height: number } | undefined {
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  }
  if (chunk === 'VP8L') {
    const b1 = buffer[21]!, b2 = buffer[22]!, b3 = buffer[23]!, b4 = buffer[24]!;
    return { width: 1 + (b1 | ((b2 & 0x3f) << 8)), height: 1 + ((b2 >> 6) | (b3 << 2) | ((b4 & 0x0f) << 10)) };
  }
  if (chunk === 'VP8 ') {
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return undefined;
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  return undefined;
}

export function sniffImage(buffer: Buffer): SniffedImage | undefined {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    try {
      const png = PNG.sync.read(buffer);
      return { contentType: 'image/png', width: png.width, height: png.height };
    } catch { return undefined; }
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    try {
      const image = jpeg.decode(buffer, { useTArray: true });
      return { contentType: 'image/jpeg', width: image.width, height: image.height };
    } catch { return undefined; }
  }
  if (buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const dimensions = webpDimensions(buffer);
    return dimensions ? { contentType: 'image/webp', ...dimensions } : undefined;
  }
  return undefined;
}

const linkInput = z.strictObject({ url: z.string().max(2048).nullable() });

export function validateLogoLinkUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  if (/[\s\x00-\x1f\x7f]/.test(value)) throw new BadRequestException('Invalid logo link URL');
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new BadRequestException('Invalid logo link URL'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new BadRequestException('Logo link URL must be an https URL without credentials');
  }
  return parsed.toString();
}

type AssetRow = typeof tenantBrandingAssets.$inferSelect;

function assetView(row: AssetRow) {
  return {
    kind: row.kind as BrandingKind, contentType: row.contentType, byteSize: row.byteSize,
    width: row.width, height: row.height, sha256: row.sha256, updatedAt: row.updatedAt,
  };
}

@Injectable()
export class BrandingService {
  private run<T>(context: TenantContext, operation: (tx: TenantTransaction) => Promise<T>) {
    if ((context as TenantContext & { tokenId?: string }).tokenId) throw new ForbiddenException('无权限');
    return withTenantTransaction(context, async (tx) => {
      const [member] = await tx.select().from(tenantMembers).where(and(
        eq(tenantMembers.tenantId, context.tenantId), eq(tenantMembers.userId, context.userId),
      ));
      if (!member?.isAdmin || member.disabledAt || member.memberKind !== 'member') throw new ForbiddenException('无权限');
      return operation(tx);
    });
  }

  async view(context: TenantContext) {
    return this.run(context, async (tx) => {
      const [tenant] = await tx.select({ brandLogoLinkUrl: tenants.brandLogoLinkUrl })
        .from(tenants).where(eq(tenants.id, context.tenantId));
      const rows = await tx.select().from(tenantBrandingAssets)
        .where(eq(tenantBrandingAssets.tenantId, context.tenantId));
      return {
        logoLinkUrl: tenant?.brandLogoLinkUrl ?? null,
        assets: rows.map(assetView),
        limits: BRANDING_LIMITS,
      };
    });
  }

  async putAsset(context: TenantContext, kind: BrandingKind, body: Buffer, declaredType: string | undefined) {
    const limits = BRANDING_LIMITS[kind];
    if (!Buffer.isBuffer(body) || body.length === 0) throw new BadRequestException('Empty image upload');
    if (body.length > limits.maxBytes) {
      throw new BadRequestException(`Image exceeds the ${limits.maxBytes} byte limit for ${kind}`);
    }
    const sniffed = sniffImage(body);
    if (!sniffed) throw new BadRequestException('Only PNG, JPEG and WebP raster images are accepted');
    // Uploads travel as application/octet-stream (the platform raw-body
    // convention); an explicitly declared image type must still match
    // the sniffed content exactly.
    const declared = declaredType?.split(';')[0]!.trim().toLowerCase();
    if (declared && declared.startsWith('image/') && declared !== sniffed.contentType) {
      throw new BadRequestException('Declared Content-Type does not match the image content');
    }
    if (sniffed.width > limits.maxWidth || sniffed.height > limits.maxHeight
      || sniffed.width < 1 || sniffed.height < 1) {
      throw new BadRequestException(`Image dimensions exceed the ${limits.maxWidth}x${limits.maxHeight} limit for ${kind}`);
    }
    const sha256 = createHash('sha256').update(body).digest('hex');
    const storageKey = brandingKey(context.tenantId, randomUUID());
    await fileStorage().put(storageKey, body);
    try {
      const result = await this.run(context, async (tx) => {
        const [previous] = await tx.select().from(tenantBrandingAssets).where(and(
          eq(tenantBrandingAssets.tenantId, context.tenantId), eq(tenantBrandingAssets.kind, kind),
        ));
        const values = {
          tenantId: context.tenantId, kind, storageKey, contentType: sniffed.contentType,
          byteSize: body.length, width: sniffed.width, height: sniffed.height, sha256,
          updatedBy: context.userId, updatedAt: new Date().toISOString(),
        };
        const [row] = await tx.insert(tenantBrandingAssets).values(values)
          .onConflictDoUpdate({ target: [tenantBrandingAssets.tenantId, tenantBrandingAssets.kind], set: values })
          .returning();
        await writeTenantAudit(tx, context, 'tenant.branding.updated', 'tenant_branding_asset', kind, {
          contentType: sniffed.contentType, byteSize: body.length, width: sniffed.width, height: sniffed.height, sha256,
        });
        return { view: assetView(row!), replacedKey: previous && previous.storageKey !== storageKey ? previous.storageKey : undefined };
      });
      if (result.replacedKey) await fileStorage().remove(result.replacedKey).catch(() => undefined);
      return result.view;
    } catch (error) {
      await fileStorage().remove(storageKey).catch(() => undefined);
      throw error;
    }
  }

  async deleteAsset(context: TenantContext, kind: BrandingKind) {
    const removedKey = await this.run(context, async (tx) => {
      const [previous] = await tx.select().from(tenantBrandingAssets).where(and(
        eq(tenantBrandingAssets.tenantId, context.tenantId), eq(tenantBrandingAssets.kind, kind),
      ));
      if (!previous) return undefined;
      await tx.delete(tenantBrandingAssets).where(and(
        eq(tenantBrandingAssets.tenantId, context.tenantId), eq(tenantBrandingAssets.kind, kind),
      ));
      await writeTenantAudit(tx, context, 'tenant.branding.removed', 'tenant_branding_asset', kind, {});
      return previous.storageKey;
    });
    if (removedKey) await fileStorage().remove(removedKey).catch(() => undefined);
    return { removed: Boolean(removedKey) };
  }

  async setLink(context: TenantContext, raw: string | null) {
    const url = validateLogoLinkUrl(raw);
    return this.run(context, async (tx) => {
      await tx.update(tenants).set({ brandLogoLinkUrl: url }).where(eq(tenants.id, context.tenantId));
      await writeTenantAudit(tx, context, 'tenant.branding.link_updated', 'tenant', context.tenantId, { url });
      return { logoLinkUrl: url };
    });
  }
}

const assetSchema = z.object({
  kind: z.enum(['logo', 'background']), contentType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  byteSize: z.number().int(), width: z.number().int(), height: z.number().int(),
  sha256: z.string(), updatedAt: z.string(),
});
export const brandingHttp = {
  linkInput,
  asset: assetSchema,
  view: z.object({
    logoLinkUrl: z.string().nullable(), assets: z.array(assetSchema),
    limits: z.object({
      logo: z.object({ maxBytes: z.number().int(), maxWidth: z.number().int(), maxHeight: z.number().int() }),
      background: z.object({ maxBytes: z.number().int(), maxWidth: z.number().int(), maxHeight: z.number().int() }),
    }),
  }),
  removed: z.object({ removed: z.boolean() }),
  link: z.object({ logoLinkUrl: z.string().nullable() }),
  publicView: z.object({
    tenantName: z.string(), logoLinkUrl: z.string().nullable(),
    logoUrl: z.string().nullable(), backgroundUrl: z.string().nullable(),
  }),
};

interface RawRequest { body?: unknown; headers: Record<string, string | string[] | undefined> }

@ApiTags('tenant-branding')
@ApiBearerAuth()
@Controller('tenant/branding')
@UseGuards(SessionGuard)
export class TenantBrandingController {
  constructor(private readonly branding: BrandingService) {}

  @Get()
  view(@AuthenticatedTenant() context: TenantContext) { return this.branding.view(context); }

  @Put('logo')
  @HttpCode(200)
  putLogo(@AuthenticatedTenant() context: TenantContext, @Req() request: RawRequest) {
    return this.branding.putAsset(context, 'logo', request.body as Buffer,
      typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : undefined);
  }

  @Put('background')
  @HttpCode(200)
  putBackground(@AuthenticatedTenant() context: TenantContext, @Req() request: RawRequest) {
    return this.branding.putAsset(context, 'background', request.body as Buffer,
      typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : undefined);
  }

  @Delete('logo')
  deleteLogo(@AuthenticatedTenant() context: TenantContext) { return this.branding.deleteAsset(context, 'logo'); }

  @Delete('background')
  deleteBackground(@AuthenticatedTenant() context: TenantContext) { return this.branding.deleteAsset(context, 'background'); }

  @Put('link')
  @HttpCode(200)
  setLink(@AuthenticatedTenant() context: TenantContext, @Body() body: unknown) {
    return this.branding.setLink(context, parseInput(linkInput, body).url);
  }
}

@ApiTags('public-branding')
@Controller('public-branding')
export class PublicBrandingController {
  @Get(':tenantId')
  @Header('Cache-Control', 'public, max-age=60')
  async view(@Param('tenantId') raw: string) {
    const tenantId = parseInput(identifier, raw);
    const branding = await getTenantBranding(tenantId);
    if (!branding) throw new NotFoundException('Tenant not found');
    const has = (kind: BrandingKind) => branding.assets.some((asset) => asset.kind === kind);
    return {
      tenantName: branding.tenantName,
      logoLinkUrl: branding.logoLinkUrl,
      logoUrl: has('logo') ? `/public-branding/${tenantId}/logo` : null,
      backgroundUrl: has('background') ? `/public-branding/${tenantId}/background` : null,
    };
  }

  private async asset(raw: string, kind: BrandingKind) {
    const tenantId = parseInput(identifier, raw);
    const branding = await getTenantBranding(tenantId);
    const asset = branding?.assets.find((entry) => entry.kind === kind);
    if (!asset) throw new NotFoundException('Branding asset not found');
    const data = await fileStorage().read(asset.storageKey, asset.sha256);
    return new StreamableFile(data, { type: asset.contentType, length: data.length });
  }

  @Get(':tenantId/logo')
  @Header('Cache-Control', 'public, max-age=60')
  logo(@Param('tenantId') raw: string) { return this.asset(raw, 'logo'); }

  @Get(':tenantId/background')
  @Header('Cache-Control', 'public, max-age=60')
  background(@Param('tenantId') raw: string) { return this.asset(raw, 'background'); }
}
