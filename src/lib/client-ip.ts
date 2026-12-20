/**
 * Client IP from request headers. Edge-safe: no Node APIs.
 *
 * Order: `x-vercel-forwarded-for`, then `x-real-ip`. Never the first hop of
 * `x-forwarded-for` — a client can set that.
 */

function firstHeaderIp(headers: Headers, name: string): string | null {
  const raw = headers.get(name)?.split(",")[0]?.trim();
  return raw ? raw : null;
}

/**
 * Platform-set client IP. Returns null when neither trusted header is
 * present (local dev), so an IP-keyed counter can be skipped.
 */
export function getTrustedPlatformClientIp(headers: Headers): string | null {
  return firstHeaderIp(headers, "x-vercel-forwarded-for") ?? firstHeaderIp(headers, "x-real-ip");
}

/**
 * Same trusted-header order as {@link getTrustedPlatformClientIp}, with
 * `"unknown"` when neither header is present.
 */
export function getClientIpFromHeaders(headers: Headers): string {
  return getTrustedPlatformClientIp(headers) ?? "unknown";
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

function parseIpv6Hextets(ip: string): number[] | null {
  const lower = ip.trim().toLowerCase();
  if (!lower.includes(":")) return null;
  const halves = lower.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const out: number[] = [];
    for (const piece of side.split(":")) {
      if (piece.includes(".")) {
        const v4 = parseIpv4(piece);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
      out.push(parseInt(piece, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const all = parseSide(halves[0]!);
    return all && all.length === 8 ? all : null;
  }
  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1]!);
  if (!left || !right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 0) return null;
  return [...left, ...Array(fill).fill(0), ...right];
}

function ipv4FromMapped(hextets: number[]): string | null {
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    const hi = hextets[6]!;
    const lo = hextets[7]!;
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return null;
}

function formatHextet(n: number): string {
  return n.toString(16);
}

/**
 * Rate-limit key for a client IP. IPv4 is unchanged. IPv6 uses the /64
 * prefix so a client cannot rotate the lower 64 bits. IPv4-mapped IPv6
 * is treated as IPv4.
 */
export function rateLimitClientIpKey(ip: string): string {
  const trimmed = ip.trim();
  if (!trimmed) return trimmed;
  const zone = trimmed.indexOf("%");
  const unzoned = zone >= 0 ? trimmed.slice(0, zone) : trimmed;
  const v4 = parseIpv4(unzoned);
  if (v4) return `${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`;
  const hextets = parseIpv6Hextets(unzoned);
  if (!hextets) return trimmed;
  const mapped = ipv4FromMapped(hextets);
  if (mapped) return mapped;
  return `${formatHextet(hextets[0]!)}:${formatHextet(hextets[1]!)}:${formatHextet(hextets[2]!)}:${formatHextet(hextets[3]!)}::/64`;
}
