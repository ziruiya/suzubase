/**
 * Minimal local typings for the two pure-JS image codecs used by
 * thumbnails.ts. Declared locally instead of adding @types packages:
 * jpeg-js ships no types at all, and only the sync surface used by
 * thumbnails.ts is described here.
 */
declare module 'pngjs' {
  export class PNG {
    constructor(options?: { width?: number; height?: number });
    width: number;
    height: number;
    data: Buffer;
    static sync: {
      read(buffer: Buffer): PNG;
      write(png: PNG): Buffer;
    };
  }
}

declare module 'jpeg-js' {
  export interface RawImageData<T = Uint8Array> {
    width: number;
    height: number;
    data: T;
  }
  const jpeg: {
    decode(data: Buffer | Uint8Array, options?: {
      useTArray?: boolean;
      colorTransform?: boolean;
      formatAsRGBA?: boolean;
      tolerantDecoding?: boolean;
      maxResolutionInMP?: number;
      maxMemoryUsageInMB?: number;
    }): RawImageData<Uint8Array>;
    encode(image: RawImageData<Buffer | Uint8Array>, quality?: number): RawImageData<Buffer>;
  };
  export default jpeg;
}
