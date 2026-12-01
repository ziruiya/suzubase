import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';

/**
 * R7 wave 1 (P2): server-side attachment thumbnails.
 *
 * Pure-JS codecs (pngjs / jpeg-js) are used deliberately: the runtime
 * image is node:24-alpine and a native codec would add a platform build
 * step for a cosmetic-path feature. Source files are capped at 8 MiB by
 * the upload path; a pixel cap below additionally refuses decompression
 * bombs before any large allocation happens.
 *
 * Semantics: `size` is the field's thumbnailSize tier (50/150/250/500).
 * The image is scaled so its longest side equals `size`; images that
 * already fit are returned byte-identical (no re-encode). The output
 * format always matches the input format.
 */

export const thumbnailSizes = [50, 150, 250, 500] as const;
export type ThumbnailSize = (typeof thumbnailSizes)[number];

const maxPixels = 50_000_000;

interface RgbaImage { width: number; height: number; data: Buffer }

function decode(data: Buffer, contentType: string): RgbaImage | null {
  try {
    if (contentType === 'image/png') {
      const png = PNG.sync.read(data);
      if (png.width * png.height > maxPixels) return null;
      return { width: png.width, height: png.height, data: png.data };
    }
    if (contentType === 'image/jpeg') {
      const raw = jpeg.decode(data, { useTArray: true, formatAsRGBA: true });
      if (!raw || raw.width * raw.height > maxPixels) return null;
      return { width: raw.width, height: raw.height, data: Buffer.from(raw.data) };
    }
  } catch {
    return null;
  }
  return null;
}

function encode(image: RgbaImage, contentType: string): Buffer {
  if (contentType === 'image/png') {
    const png = new PNG({ width: image.width, height: image.height });
    png.data = image.data;
    return PNG.sync.write(png);
  }
  return Buffer.from(jpeg.encode({ width: image.width, height: image.height, data: image.data }, 82).data);
}

/** Bilinear resample of an RGBA buffer. */
function resize(source: RgbaImage, targetWidth: number, targetHeight: number): RgbaImage {
  const { width: sw, height: sh, data: src } = source;
  const out = Buffer.alloc(targetWidth * targetHeight * 4);
  const xRatio = sw / targetWidth;
  const yRatio = sh / targetHeight;
  for (let y = 0; y < targetHeight; y++) {
    const srcY = Math.min(sh - 1, (y + 0.5) * yRatio - 0.5);
    const y0 = Math.max(0, Math.floor(srcY));
    const y1 = Math.min(sh - 1, y0 + 1);
    const fy = Math.min(1, Math.max(0, srcY - y0));
    for (let x = 0; x < targetWidth; x++) {
      const srcX = Math.min(sw - 1, (x + 0.5) * xRatio - 0.5);
      const x0 = Math.max(0, Math.floor(srcX));
      const x1 = Math.min(sw - 1, x0 + 1);
      const fx = Math.min(1, Math.max(0, srcX - x0));
      const target = (y * targetWidth + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        const top = src[(y0 * sw + x0) * 4 + channel] * (1 - fx) + src[(y0 * sw + x1) * 4 + channel] * fx;
        const bottom = src[(y1 * sw + x0) * 4 + channel] * (1 - fx) + src[(y1 * sw + x1) * 4 + channel] * fx;
        out[target + channel] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return { width: targetWidth, height: targetHeight, data: out };
}

export function makeThumbnail(data: Buffer, contentType: string, size: number):
  { data: Buffer; contentType: string } | null {
  if (contentType !== 'image/png' && contentType !== 'image/jpeg') return null;
  const image = decode(data, contentType);
  if (!image) return null;
  const longest = Math.max(image.width, image.height);
  if (longest <= size) return { data, contentType };
  const scale = size / longest;
  const targetWidth = Math.max(1, Math.round(image.width * scale));
  const targetHeight = Math.max(1, Math.round(image.height * scale));
  return { data: encode(resize(image, targetWidth, targetHeight), contentType), contentType };
}

/**
 * In-process thumbnail cache. File contents are immutable per file id
 * (a replaced attachment is a new file), so entries never go stale;
 * the byte cap only bounds memory.
 */
class ThumbnailCache {
  private readonly entries = new Map<string, { data: Buffer; contentType: string }>();
  private bytes = 0;

  constructor(private readonly capBytes = 32 * 1024 * 1024) {}

  get(key: string) {
    const hit = this.entries.get(key);
    if (hit) {
      // Refresh recency so hot thumbnails survive eviction.
      this.entries.delete(key);
      this.entries.set(key, hit);
    }
    return hit;
  }

  set(key: string, value: { data: Buffer; contentType: string }) {
    if (value.data.length > this.capBytes) return;
    const previous = this.entries.get(key);
    if (previous) this.bytes -= previous.data.length;
    this.entries.set(key, value);
    this.bytes += value.data.length;
    while (this.bytes > this.capBytes) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined || oldest === key) break;
      this.bytes -= this.entries.get(oldest)!.data.length;
      this.entries.delete(oldest);
    }
  }
}

export const thumbnailCache = new ThumbnailCache();
