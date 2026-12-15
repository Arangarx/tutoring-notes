export type Rgb = [number, number, number];

/** Parse a hex or rgb/rgba color into channels. Alpha is ignored here. */
export function colorChannels(input: string): Rgb | null {
  const raw = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{6})$/.exec(raw);
  if (hex) {
    const n = Number.parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const short = /^#([0-9a-f]{3})$/.exec(raw);
  if (short) {
    const h = short[1]!;
    return [
      Number.parseInt(h[0]! + h[0]!, 16),
      Number.parseInt(h[1]! + h[1]!, 16),
      Number.parseInt(h[2]! + h[2]!, 16),
    ];
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(raw);
  if (!rgb) return null;
  return [Math.round(Number(rgb[1])), Math.round(Number(rgb[2])), Math.round(Number(rgb[3]))];
}

/** Alpha from an rgba() fill. Opaque rgb() and hex are 1. */
export function fillAlpha(input: string): number {
  const match = /rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/i.exec(
    input.trim(),
  );
  if (!match) return 1;
  const alpha = Number(match[1]);
  return Number.isFinite(alpha) ? alpha : 1;
}
