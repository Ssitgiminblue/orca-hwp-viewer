/** Retains raw font bytes within a byte budget, refreshing recency on reads. */
export class FontByteCache {
  private entries = new Map<string, Uint8Array>();
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  has(id: string): boolean {
    return this.entries.has(id);
  }

  get(id: string): Uint8Array | undefined {
    const bytes = this.entries.get(id);
    if (bytes) {
      this.entries.delete(id);
      this.entries.set(id, bytes);
    }
    return bytes;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  set(faceId: string, bytes: Uint8Array): void {
    if (bytes.byteLength > this.maxBytes) {
      return;
    }
    const existing = this.entries.get(faceId);
    if (existing) {
      this.totalBytes -= existing.byteLength;
      this.entries.delete(faceId);
    }
    while (this.totalBytes + bytes.byteLength > this.maxBytes) {
      const oldest = this.entries.entries().next();
      if (oldest.done) {
        break;
      }
      this.totalBytes -= oldest.value[1].byteLength;
      this.entries.delete(oldest.value[0]);
    }
    this.entries.set(faceId, bytes);
    this.totalBytes += bytes.byteLength;
  }
}
