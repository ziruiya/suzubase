import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

// Pure-JS codecs keep the API image free of native build steps (the
// production image is node:24-alpine). PNG/JPEG cover the formats the
// thumbnail contract promises; anything else falls back to download.
const MAX_PIXELS = 50_000_000; // decompression-bomb guard
const CACHE_LIMIT_BYTES = 32 * 1024 * 1024;

export interface ThumbnailResult {
  contentType: 'image/png' | 'image/jpeg';
  data: Buffer;
}

interface RgbaImage {
  width: number;
  height: number;
  data: Buffer | Uint8Array;
}

// W1-CODE-01: dimensions are probed from the container headers BEFORE any
// pixel decode, so a small compressed file declaring a huge canvas is
// rejected without the decoder allocating for it. The JPEG decoder also
// gets its own resolution/memory caps as a second line of defense.
export function probeImageDimensions(contentType: string, data: Buffer): { width: number; height: number } | null {
  if (contentType === 'image/png') {
    if (data.length < 24) return null;
    if (data.readUInt32BE(0) !== 0x89504e47 || data.readUInt32BE(4) !== 0x0d0a1a0a) return null;
    if (data.toString('ascii', 12, 16) !== 'IHDR') return null;
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (contentType === 'image/jpeg') {
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 1 < data.length) {
      if (data[offset] !== 0xff) return null;
      const marker = data[offset + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (offset + 9 > data.length) return null;
        return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      if (marker === 0xda) return null; // scan data before any SOF: not a layout we trust
      if (offset + 4 > data.length) return null;
      const segmentLength = data.readUInt16BE(offset + 2);
      if (segmentLength < 2) return null;
      offset += 2 + segmentLength;
    }
    return null;
  }
  return null;
}

function decode(contentType: string, data: Buffer): RgbaImage | null {
  try {
    if (contentType === 'image/png') {
      const png = PNG.sync.read(data);
      return { width: png.width, height: png.height, data: png.data };
    }
    if (contentType === 'image/jpeg') {
      const decoded = jpeg.decode(data, {
        useTArray: true,
        maxResolutionInMP: MAX_PIXELS / 1_000_000,
        maxMemoryUsageInMB: 256,
      });
      return { width: decoded.width, height: decoded.height, data: decoded.data };
    }
  } catch {
    return null;
  }
  return null;
}

function encode(contentType: string, image: RgbaImage): Buffer | null {
  try {
    if (contentType === 'image/png') {
      const png = new PNG({ width: image.width, height: image.height });
      png.data = Buffer.from(image.data);
      return PNG.sync.write(png);
    }
    if (contentType === 'image/jpeg') {
      return Buffer.from(jpeg.encode({ width: image.width, height: image.height, data: image.data }, 85).data);
    }
  } catch {
    return null;
  }
  return null;
}

// Bilinear resample on RGBA pixels; aspect preserved by the caller.
function downscale(image: RgbaImage, targetWidth: number, targetHeight: number): RgbaImage {
  const { width, height, data } = image;
  const out = Buffer.alloc(targetWidth * targetHeight * 4);
  const xRatio = width / targetWidth;
  const yRatio = height / targetHeight;
  for (let y = 0; y < targetHeight; y += 1) {
    const srcY = Math.min(height - 1, (y + 0.5) * yRatio - 0.5);
    const y0 = Math.max(0, Math.floor(srcY));
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = Math.min(1, Math.max(0, srcY - y0));
    for (let x = 0; x < targetWidth; x += 1) {
      const srcX = Math.min(width - 1, (x + 0.5) * xRatio - 0.5);
      const x0 = Math.max(0, Math.floor(srcX));
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = Math.min(1, Math.max(0, srcX - x0));
      const target = (y * targetWidth + x) * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        const top = data[(y0 * width + x0) * 4 + channel] * (1 - fx) + data[(y0 * width + x1) * 4 + channel] * fx;
        const bottom = data[(y1 * width + x0) * 4 + channel] * (1 - fx) + data[(y1 * width + x1) * 4 + channel] * fx;
        out[target + channel] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return { width: targetWidth, height: targetHeight, data: out };
}

export function makeThumbnail(data: Buffer, contentType: string, size: number): ThumbnailResult | null {
  const probed = probeImageDimensions(contentType, data);
  if (!probed || probed.width < 1 || probed.height < 1 || probed.width * probed.height > MAX_PIXELS) return null;
  const image = decode(contentType, data);
  if (!image) return null;
  if (image.width !== probed.width || image.height !== probed.height) return null;
  const longest = Math.max(image.width, image.height);
  if (longest <= size) {
    // Never upscale: the stored bytes already fit the tier.
    return { contentType: contentType === 'image/png' ? 'image/png' : 'image/jpeg', data };
  }
  const scale = size / longest;
  const targetWidth = Math.max(1, Math.round(image.width * scale));
  const targetHeight = Math.max(1, Math.round(image.height * scale));
  const encoded = encode(contentType, downscale(image, targetWidth, targetHeight));
  if (!encoded) return null;
  return { contentType: contentType === 'image/png' ? 'image/png' : 'image/jpeg', data: encoded };
}

// Process-level render cache. File bytes are immutable per file id (the
// key also carries the content hash), and FileService always authorizes
// before consulting this cache; responses are no-store, so a cached
// render can never outlive a revocation.
class ThumbnailCache {
  private readonly entries = new Map<string, ThumbnailResult>();
  private bytes = 0;

  get(key: string): ThumbnailResult | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: ThumbnailResult): void {
    if (value.data.length > CACHE_LIMIT_BYTES) return;
    const previous = this.entries.get(key);
    if (previous) this.bytes -= previous.data.length;
    this.entries.set(key, value);
    this.bytes += value.data.length;
    while (this.bytes > CACHE_LIMIT_BYTES && this.entries.size > 1) {
      const oldest = this.entries.keys().next().value as string;
      const evicted = this.entries.get(oldest);
      if (evicted) this.bytes -= evicted.data.length;
      this.entries.delete(oldest);
    }
  }
}

export const thumbnailCache = new ThumbnailCache();
