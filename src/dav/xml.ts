import { SaxesParser } from "saxes";
import { DavError, type Resource } from "./store.ts";

export type Name = { uri: string; local: string };
export type Element = Name & {
  children: Element[];
  text: string;
  attrs: { uri: string; local: string; value: string; qname: string }[];
  qname: string;
  namespaces: [string, string][];
  content: (string | Element)[];
};
export const DAV = "DAV:";
export const xmlEscape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
    .replaceAll("\r", "&#13;");
// XML normalizes literal TAB/LF/CR in attributes; references preserve their value.
const xmlAttributeEscape = (value: string) =>
  xmlEscape(value).replaceAll("\t", "&#9;").replaceAll("\n", "&#10;");
export const sameName = (a: Name, b: Name) => a.uri === b.uri && a.local === b.local;
export const isDav = (a: Name, local: string) => a.uri === DAV && a.local === local;
export const href = (resource: Pick<Resource, "path" | "kind">) =>
  "/dav" +
  resource.path.split("/").map(encodeURIComponent).join("/") +
  (resource.kind === "directory" && resource.path !== "/" ? "/" : "");
export const tag = (name: Name, contents = "") => {
  if (name.uri === DAV) return `<D:${name.local}>${contents}</D:${name.local}>`;
  if (!name.uri) return `<${name.local} xmlns="">${contents}</${name.local}>`;
  return `<P:${name.local} xmlns:P="${xmlAttributeEscape(name.uri)}">${contents}</P:${name.local}>`;
};

// Serialize only elements produced by the namespace-aware, bounded parser.
// Preserve child/text order and in-scope namespaces (including those used by
// QName-valued attributes). Never interpolate raw request XML.
export function serializeElement(element: Element, inherited?: Map<string, string>): string {
  const declarations = element.namespaces
    .filter(
      ([prefix, uri]) => prefix !== "xml" && prefix !== "xmlns" && inherited?.get(prefix) !== uri,
    )
    .map(([prefix, uri]) => ` xmlns${prefix ? ":" + prefix : ""}="${xmlAttributeEscape(uri)}"`)
    .join("");
  const attributes = element.attrs
    .map((attribute) => ` ${attribute.qname}="${xmlAttributeEscape(attribute.value)}"`)
    .join("");
  const currentNamespaces = new Map(element.namespaces);
  const content = element.content
    .map((part) =>
      typeof part === "string" ? xmlEscape(part) : serializeElement(part, currentNamespaces),
    )
    .join("");
  return `<${element.qname}${declarations}${attributes}>${content}</${element.qname}>`;
}

export async function readBounded(request: Request, max: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get("Content-Length") ?? 0) > max)
    throw new DavError(413, "Request body too large");
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > max) {
        await reader.cancel();
        throw new DavError(413, "Request body too large");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export async function parseXml(request: Request) {
  const body = await readBounded(request, 65536);
  if (!body.length) return null;
  try {
    const parser = new SaxesParser({
      xmlns: true,
      defaultXMLVersion: "1.0",
      forceXMLVersion: true,
    });
    const stack: Element[] = [];
    let root: Element | null = null;
    let count = 0;
    parser.on("doctype", () => {
      throw new Error("DTD forbidden");
    });
    parser.on("error", (error) => {
      throw error;
    });
    parser.on("opentag", (node) => {
      if (++count > 256 || stack.length >= 16) throw new Error("XML complexity exceeded");
      const parent = stack[stack.length - 1];
      const namespaces = new Map(parent?.namespaces ?? [["", ""]]);
      for (const a of Object.values(node.attributes)) {
        if (a.uri === "http://www.w3.org/2000/xmlns/")
          namespaces.set(a.name === "xmlns" ? "" : a.local, a.value);
      }
      const element: Element = {
        qname: node.name,
        namespaces: [...namespaces],
        content: [],
        uri: node.uri,
        local: node.local,
        children: [],
        text: "",
        attrs: Object.values(node.attributes)
          .filter((a) => a.uri !== "http://www.w3.org/2000/xmlns/")
          .map((a) => ({ uri: a.uri, local: a.local, value: a.value, qname: a.name })),
      };
      // Language and whitespace handling can be inherited from the request wrapper.
      for (const inherited of parent?.attrs ?? []) {
        if (
          inherited.uri === "http://www.w3.org/XML/1998/namespace" &&
          ["lang", "space"].includes(inherited.local) &&
          !element.attrs.some((a) => sameName(a, inherited))
        )
          element.attrs.push(inherited);
      }
      if (parent) {
        parent.children.push(element);
        parent.content.push(element);
      } else root = element;
      stack.push(element);
    });
    const append = (value: string) => {
      if (stack.length) {
        stack[stack.length - 1].text += value;
        stack[stack.length - 1].content.push(value);
      }
    };
    parser.on("text", append);
    parser.on("cdata", append);
    parser.on("closetag", () => {
      stack.pop();
    });
    parser.write(new TextDecoder("utf-8", { fatal: true }).decode(body)).close();
    return root as Element | null;
  } catch {
    throw new DavError(400, "Malformed or unsupported XML");
  }
}

export function multiStatus(responses: string[]) {
  return new Response(
    `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join("")}</D:multistatus>`,
    {
      status: 207,
      headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" },
    },
  );
}
export function propstat(properties: string[], status: string) {
  return properties.length
    ? `<D:propstat><D:prop>${properties.join("")}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>`
    : "";
}
export function response(resource: Resource, properties: string[]) {
  return `<D:response><D:href>${xmlEscape(href(resource))}</D:href>${properties.join("")}</D:response>`;
}
