import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".webmanifest", ".svg", ".txt"]);

/**
 * The app's page runs only its own scripts and talks only to this server. Inline styles are
 * allowed because the terminal (xterm.js) adds its colours, font and layout that way; images,
 * fonts and connections stay limited, so a style can't send anything to another site.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");

interface Asset {
  body: Buffer;
  type: string;
  /** Strong validator for the bytes as stored; each compressed copy gets its own suffix. */
  etag: string;
  /** Built Vite assets have a content hash in their name, so they never change. */
  immutable: boolean;
  /** Whether it will have compressed copies, so caches must key on Accept-Encoding. */
  compressible: boolean;
  gzip?: Buffer;
  br?: Buffer;
}

export interface StaticSite {
  /** Answers a GET or HEAD for a page or asset. Returns false when the path isn't one. */
  serve(req: IncomingMessage, res: ServerResponse, pathname: string): boolean;
  /** Resolves once every file has its compressed copies; until then they go out uncompressed. */
  ready: Promise<void>;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : entry.isFile() ? [path] : [];
  });
}

const extension = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot).toLowerCase();
};

/**
 * Serves the built web app from memory. Files are read once at start, so no request can reach
 * the file system, and a path that isn't one of them can't name anything outside `root`.
 */
/**
 * The policy with `frames` allowed in frames, such as the dev server preview's own origin, and
 * `connect` as other addresses of this same server the page may call.
 */
export function contentSecurityPolicy(
  frames: readonly string[] = [],
  connect: readonly string[] = [],
): string {
  const policy = connect.length
    ? CONTENT_SECURITY_POLICY.replace("connect-src 'self'", `$& ${connect.join(" ")}`)
    : CONTENT_SECURITY_POLICY;
  return frames.length ? `${policy}; frame-src ${frames.join(" ")}` : policy;
}

export function createStaticSite(
  root: string,
  { frames = [], connect = [] }: { frames?: readonly string[]; connect?: readonly string[] } = {},
): StaticSite | undefined {
  const policy = contentSecurityPolicy(frames, connect);
  let files: string[];
  try {
    if (!statSync(root).isDirectory()) return undefined;
    files = walk(root);
  } catch {
    return undefined;
  }
  const assets = new Map<string, Asset>();
  for (const file of files) {
    const name = `/${relative(root, file).split(sep).join("/")}`;
    // Source maps stay on disk: they are large, and nothing in the page asks for them.
    if (name.endsWith(".map")) continue;
    const body = readFileSync(file);
    const ext = extension(name);
    assets.set(name, {
      body,
      type: TYPES[ext] ?? "application/octet-stream",
      etag: createHash("sha256").update(body).digest("base64url").slice(0, 27),
      immutable: name.startsWith("/assets/"),
      compressible: COMPRESSIBLE.has(ext) && body.length > 1024,
    });
  }
  const index = assets.get("/index.html");
  if (!index) return undefined;

  const ready = Promise.all(
    [...assets.entries()]
      .filter(([, asset]) => asset.compressible)
      .map(async ([, asset]) => {
        const [g, b] = await Promise.all([
          gzipAsync(asset.body, { level: 9 }),
          brotli(asset.body, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: 11,
              [constants.BROTLI_PARAM_SIZE_HINT]: asset.body.length,
            },
          }),
        ]);
        if (g.length < asset.body.length) asset.gzip = g;
        if (b.length < asset.body.length) asset.br = b;
      }),
  ).then(() => undefined);

  return {
    ready,
    serve(req, res, pathname) {
      if (req.method !== "GET" && req.method !== "HEAD") return false;
      let asset = assets.get(pathname);
      // Any page path that isn't a file gets the app; a missing asset stays a 404.
      const last = pathname.slice(pathname.lastIndexOf("/") + 1);
      if (!asset && !pathname.startsWith("/assets/") && extension(last) === "") asset = index;
      if (!asset) return false;
      send(req, res, asset, policy);
      return true;
    },
  };
}

function send(req: IncomingMessage, res: ServerResponse, asset: Asset, policy: string): void {
  const accepts = parseAcceptEncoding(req.headers["accept-encoding"]);
  const br = asset.br && (accepts.get("br") ?? 0) > 0 ? asset.br : undefined;
  const gz = asset.gzip && (accepts.get("gzip") ?? 0) > 0 ? asset.gzip : undefined;
  // Brotli is smaller, so it wins unless the client clearly prefers gzip.
  const encoding =
    br && (!gz || (accepts.get("br") ?? 0) >= (accepts.get("gzip") ?? 0))
      ? "br"
      : gz
        ? "gzip"
        : undefined;
  const body =
    encoding === "br" ? (br as Buffer) : encoding === "gzip" ? (gz as Buffer) : asset.body;
  const etag = `"${asset.etag}${encoding ? `-${encoding}` : ""}"`;
  const headers: Record<string, string | number> = {
    "content-type": asset.type,
    etag,
    "cache-control": asset.immutable ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  if (asset.type.startsWith("text/html")) {
    headers["content-security-policy"] = policy;
  }
  if (asset.compressible) headers.vary = "accept-encoding";

  if (matchesEtag(req.headers["if-none-match"], etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  if (encoding) headers["content-encoding"] = encoding;
  headers["content-length"] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
}

function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

/** Each encoding the client names, with its weight (1 when it gives none). */
function parseAcceptEncoding(header: string | undefined): Map<string, number> {
  const weights = new Map<string, number>();
  for (const part of (header ?? "").split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q ? Number(q.slice(2)) : 1;
    weights.set(name, Number.isFinite(weight) ? weight : 0);
  }
  return weights;
}
