export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

export function isContextValue(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && /^[\x21-\x7e]+$/.test(value);
}

export function normalizeSupplierOrigin(value: string, allowLoopbackHttp = false): string {
  const parsed = new URL(value);
  const isLoopback = ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(allowLoopbackHttp && parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Supplier origin must use HTTPS');
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Supplier origin must not contain credentials, a path, query, or fragment');
  }
  return parsed.origin;
}
