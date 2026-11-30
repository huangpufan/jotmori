/** Accept explicit, absolute web URLs only; URL itself repairs whitespace and backslashes. */
export function isSafeExternalUrl(raw: string): string | null {
  if (!/^https?:\/\/[^/\\?#\s]/i.test(raw) || /[\s\\\u0000-\u001f\u007f-\u009f]/u.test(raw)) return null;
  try {
    const url = new URL(raw);
    return url.hostname ? url.href : null;
  } catch { return null; }
}
