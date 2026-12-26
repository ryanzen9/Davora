export type ContentVersion = { size: number; modifiedAt: string; etag: string };
export type ByteRange = { offset: number; length: number };
export type RangeDecision =
  | { kind: "full" }
  | { kind: "partial"; range: ByteRange }
  | { kind: "unsatisfiable" };

const RANGE_SPEC = /^(?:(\d+)-(\d*)|-(\d+))$/;

/** Parses an entity-tag list; returns null for malformed field syntax. */
export function parseEtagList(header: string): string[] | null {
  const value = header.trim();
  if (value === "*") return ["*"];
  const items = value.match(/(?:W\/)?"[!#-~\x80-\xff]*"/g);
  if (
    !items?.length ||
    !/^(?:W\/)?"[!#-~\x80-\xff]*"(?:[ \t]*,[ \t]*(?:W\/)?"[!#-~\x80-\xff]*")*$/.test(value)
  )
    return null;
  return items;
}

export function etagMatches(header: string, current: string, weak = true): boolean {
  const items = parseEtagList(header);
  if (!items) return false;
  if (items.length === 1 && items[0] === "*") return true;
  return items.some((item) => (weak ? item.replace(/^W\//, "") : item) === current);
}

export function isNotModified(headers: Headers, version: ContentVersion): boolean {
  const noneMatch = headers.get("If-None-Match");
  if (noneMatch !== null) return etagMatches(noneMatch, version.etag);
  const modifiedSince = headers.get("If-Modified-Since");
  if (modifiedSince === null) return false;
  const date = Date.parse(modifiedSince);
  return (
    !Number.isNaN(date) &&
    Math.floor(Date.parse(version.modifiedAt) / 1000) <= Math.floor(date / 1000)
  );
}

function singleRange(spec: string, size: number): ByteRange | null {
  const match = RANGE_SPEC.exec(spec);
  if (!match || (!match[1] && !match[3]) || size === 0) return null;
  let start: number, end: number;
  if (!match[1]) {
    const suffix = Number(match[3]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  }
  return Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    start < size &&
    end >= start
    ? { offset: start, length: end - start + 1 }
    : null;
}

/**
 * Single byte-range support shared by DAV and public downloads. HEAD ignores
 * Range like DAV (full headers, 200). Valid multi-range requests are ignored
 * and receive the complete representation, which RFC 9110 permits for servers
 * that do not implement multipart/byteranges.
 */
export function decideRange(
  method: string,
  headers: Headers,
  version: ContentVersion,
): RangeDecision {
  if (method !== "GET") return { kind: "full" };
  const requested = headers.get("Range");
  if (requested === null) return { kind: "full" };
  const ifRange = headers.get("If-Range");
  if (ifRange !== null) {
    const etagMatch = ifRange === version.etag;
    const ifRangeDate = Date.parse(ifRange);
    const dateMatch =
      !Number.isNaN(ifRangeDate) &&
      Math.floor(Date.parse(version.modifiedAt) / 1000) <= Math.floor(ifRangeDate / 1000);
    if (!etagMatch && !dateMatch) return { kind: "full" };
  }
  const value = requested.trim();
  if (!value.startsWith("bytes=")) return { kind: "unsatisfiable" };
  const specs = value
    .slice(6)
    .split(",")
    .map((spec) => spec.trim());
  if (specs.length > 1) {
    return specs.every((spec) => RANGE_SPEC.test(spec) && /\d/.test(spec))
      ? { kind: "full" }
      : { kind: "unsatisfiable" };
  }
  const range = singleRange(specs[0] ?? "", version.size);
  return range ? { kind: "partial", range } : { kind: "unsatisfiable" };
}
