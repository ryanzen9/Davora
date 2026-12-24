/** Logical paths are decoded exactly once at the HTTP boundary. */
export function normalizePath(path: string): string {
  if (!path.startsWith("/")) throw new Error("Path must be absolute");
  if (path === "/") return "/";
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const segments = trimmed.slice(1).split("/");
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\\") ||
      Array.from(segment).some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      )
    ) {
      throw new Error("Invalid path segment");
    }
  }
  return "/" + segments.map((segment) => segment.normalize("NFC")).join("/");
}

export function davPath(pathname: string): string {
  if (pathname !== "/dav" && !pathname.startsWith("/dav/"))
    throw new Error("Outside WebDAV endpoint");
  const path = pathname.slice(4) || "/";
  return normalizePath(
    path
      .split("/")
      .map((segment) => {
        const decoded = decodeURIComponent(segment);
        if (decoded.includes("/") || decoded.includes("\\")) throw new Error("Encoded separator");
        return decoded;
      })
      .join("/"),
  );
}

export function withinScope(path: string, scope: string): boolean {
  return scope === "/" || path === scope || path.startsWith(scope + "/");
}

export function destinationPath(value: string, requestUrl: URL): string {
  const destination = new URL(value, requestUrl);
  if (
    destination.origin !== requestUrl.origin ||
    destination.username ||
    destination.password ||
    destination.search ||
    destination.hash
  ) {
    throw new Error("Invalid destination");
  }
  return davPath(destination.pathname);
}
