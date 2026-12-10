// In-process sliding 60-second window limiter (moved out of oauth.ts in
// Batch2-A X-S2 so the perimeter gate can use it without an import cycle;
// oauth.ts re-exports it). Bounded to 20,000 tracked keys.
export class WindowLimiter {
  private windows = new Map<string, number[]>();
  /**
   * Read-only probe (Batch2-A X-S2): true while `key` already holds `limit`
   * hits inside the current 60-second window. Records nothing, so a caller
   * can refuse before verifying and count only failures via exceeded().
   */
  blocked(key: string, limit: number): boolean {
    const now = Date.now();
    return (this.windows.get(key) ?? []).filter((at) => now - at < 60_000).length >= limit;
  }
  exceeded(key: string, limit: number): boolean {
    const now = Date.now();
    const fresh = (this.windows.get(key) ?? []).filter((at) => now - at < 60_000);
    if (fresh.length >= limit) {
      this.windows.set(key, fresh);
      return true;
    }
    if (!this.windows.has(key) && this.windows.size >= 20_000) {
      for (const [oldKey, entries] of this.windows) {
        if (!entries.length || now - entries[entries.length - 1] >= 60_000) this.windows.delete(oldKey);
        if (this.windows.size < 20_000) break;
      }
      if (this.windows.size >= 20_000) this.windows.delete(this.windows.keys().next().value!);
    }
    fresh.push(now);
    this.windows.set(key, fresh);
    return false;
  }
}
