// Minimal Node ambient declarations for `npm run typecheck:tests` (never bundled).
declare const process: { env: Record<string, string | undefined> };
declare const Buffer: { byteLength(value: string): number };

declare module 'node:assert/strict' {
  interface Assert {
    ok(value: unknown, message?: string): asserts value;
    equal<T>(actual: unknown, expected: T, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    notEqual(actual: unknown, expected: unknown, message?: string): void;
  }
  const assert: Assert;
  export default assert;
}

declare module 'node:fs/promises' {
  export function writeFile(path: string, data: string, encoding?: string): Promise<void>;
}
