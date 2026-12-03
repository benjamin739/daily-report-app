import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { NextRequest } from "next/server";

/**
 * HTTP stand-in for the Supabase Auth and Storage services this route calls.
 *
 * It follows the transformations in the versions this app ships or deploys against:
 * - @supabase/storage-js 2.101.0 sends a Buffer as a raw body and sets the
 *   request Content-Type from the upload's contentType option
 *   (node_modules/@supabase/storage-js/dist/index.mjs uploadOrUpdate).
 * - storage v1.104.2 fileUploadFromRequest stores that Content-Type as the
 *   object MIME type when the bucket's allowed_mime_types is null or empty
 *   (src/storage/uploader.ts). The photos bucket is created with that default
 *   (migrations/tenant/0013-add-bucket-custom-limits.sql) and SETUP.md does not
 *   set a MIME allowlist.
 * - storage v1.104.2 AssetRenderer serves the stored bytes and sets
 *   Content-Type from the stored MIME type, rewriting any type that contains
 *   "text/html" to "text/plain" and setting Content-Disposition only when the
 *   public URL asks for a download (src/storage/renderer/renderer.ts).
 * - A public GET is served for a public bucket without an authenticated caller
 *   (src/http/routes/object/getPublicObject.ts).
 *
 * The stand-in records every upload. A refusal that still stored an object
 * fails the test.
 */

const SERVICE_ROLE_PLACEHOLDER = "test-service-role-placeholder";
const USER_ACCESS_TOKEN = "test-user-access-token";
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const JPEG_1X1 = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/9k=",
  "base64",
);
const GIF_1X1 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const WEBP_1X1 = Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=", "base64");

const SVG_SCRIPT = Buffer.from(
  `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">\n` +
    `<script type="application/ecmascript">window.__uploaded = true;</script>\n` +
    `</svg>\n`,
  "utf8",
);
const XHTML_SCRIPT = Buffer.from(
  `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body>\n` +
    `<script type="application/ecmascript">window.__uploaded = true;</script>\n` +
    `</body></html>\n`,
  "utf8",
);
const HTML_SCRIPT = Buffer.from(
  `<!DOCTYPE html><html><body><script>window.__uploaded = true;</script></body></html>`,
  "utf8",
);

type StoredObject = {
  path: string;
  contentType: string;
  body: Buffer;
};

type UploadRecord = StoredObject;

const objects = new Map<string, StoredObject>();
const uploads: UploadRecord[] = [];

function resetStore() {
  objects.clear();
  uploads.length = 0;
}

function normalizeServedContentType(contentType: string | undefined): string | undefined {
  // storage v1.104.2 renderer.ts normalizeContentType
  if (contentType?.toLowerCase().includes("text/html")) return "text/plain";
  return contentType;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function storedMimeType(header: string | undefined): string {
  // storage v1.104.2 uploader.ts binary branch: header or application/octet-stream.
  // allowed_mime_types null/[] skips validateMimeType.
  return header && header.length > 0 ? header : "application/octet-stream";
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const host = `http://${req.headers.host}`;
  const url = new URL(req.url || "/", host);

  if (req.method === "GET" && url.pathname === "/auth/v1/user") {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (token !== USER_ACCESS_TOKEN) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_token", msg: "invalid token" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "00000000-0000-4000-8000-000000000001",
        aud: "authenticated",
        role: "authenticated",
        email: "foreman@example.com",
        user_metadata: { role: "foreman", full_name: "Site Foreman" },
      }),
    );
    return;
  }

  const uploadMatch = url.pathname.match(/^\/storage\/v1\/object\/photos\/(.+)$/);
  if (req.method === "POST" && uploadMatch) {
    const body = await readBody(req);
    const contentType = storedMimeType(req.headers["content-type"]);
    const path = decodeURIComponent(uploadMatch[1]);
    const record = { path, contentType, body };
    uploads.push(record);
    objects.set(path, record);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ Id: "obj", Key: `photos/${path}` }));
    return;
  }

  const publicMatch = url.pathname.match(/^\/storage\/v1\/object\/public\/photos\/(.+)$/);
  if (req.method === "GET" && publicMatch) {
    const path = decodeURIComponent(publicMatch[1]);
    const object = objects.get(path);
    if (!object) {
      res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "Not found", statusCode: "404" }));
      return;
    }
    const headers: Record<string, string> = {
      "accept-ranges": "bytes",
      "x-robots-tag": "none",
    };
    const servedType = normalizeServedContentType(object.contentType);
    if (servedType) headers["content-type"] = servedType;
    // Content-Disposition is set only when the download query is present.
    if (url.searchParams.has("download")) {
      headers["content-disposition"] = "attachment;";
    }
    res.writeHead(200, headers);
    res.end(object.body);
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not mocked", path: url.pathname, method: req.method }));
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address() as AddressInfo;
const baseUrl = `http://127.0.0.1:${address.port}`;
process.env.NEXT_PUBLIC_SUPABASE_URL = baseUrl;
process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_ROLE_PLACEHOLDER;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-placeholder";

const { POST } = await import("../src/app/api/upload-photo/route.ts");

test.after(() => server.close());

let queue = Promise.resolve();
function serial(name: string, fn: () => Promise<void>) {
  test(name, () => {
    const previous = queue;
    let release: () => void = () => {};
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(fn).finally(release);
  });
}

function uploadRequest(name: string, type: string, bytes: Buffer, token?: string) {
  const form = new FormData();
  const file = new File([bytes], name, { type });
  form.append("file", file);
  const headers = new Headers();
  if (token) headers.set("authorization", `Bearer ${token}`);
  return new NextRequest(`${baseUrl}/api/upload-photo`, {
    method: "POST",
    body: form,
    headers,
  });
}

async function postUpload(name: string, type: string, bytes: Buffer, token: string | undefined = USER_ACCESS_TOKEN) {
  resetStore();
  const response = await POST(uploadRequest(name, type, bytes, token));
  const text = await response.text();
  let json: { url?: string; error?: string } = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = {};
    }
  }
  return { response, json };
}

function scriptable(contentType: string | null): boolean {
  const essence = (contentType || "").split(";")[0].trim().toLowerCase();
  return essence === "text/html" || essence === "application/xhtml+xml" || essence === "image/svg+xml";
}

async function assertRefused(name: string, type: string, bytes: Buffer) {
  const { response, json } = await postUpload(name, type, bytes);
  if (response.status < 400 || response.status >= 500 || uploads.length !== 0 || json.url) {
    let served = "";
    if (json.url) {
      const pub = await fetch(json.url);
      const body = await pub.text();
      served =
        ` public status=${pub.status}` +
        ` content-type=${pub.headers.get("content-type")}` +
        ` content-disposition=${pub.headers.get("content-disposition")}` +
        ` scriptable=${scriptable(pub.headers.get("content-type"))}` +
        ` body=${JSON.stringify(body.slice(0, 180))}`;
    }
    assert.fail(
      `expected a 4xx and no stored object for ${name} (${type}), ` +
        `got status=${response.status} uploads=${uploads.length} url=${json.url || ""}${served} ` +
        `stored-types=${uploads.map((item) => item.contentType).join(",")}`,
    );
  }
}

function pathHasImageExtension(pathname: string, expectedExt: string): boolean {
  if (expectedExt === "jpeg") return pathname.endsWith(".jpg") || pathname.endsWith(".jpeg");
  return pathname.endsWith(`.${expectedExt}`);
}

async function assertImageStored(name: string, type: string, bytes: Buffer, expectedType: string, expectedExt: string) {
  const { response, json } = await postUpload(name, type, bytes);
  assert.equal(response.status, 200, json.error || "valid image was rejected");
  assert.equal(uploads.length, 1);
  assert.ok(json.url, "missing public url");
  const url = new URL(json.url);
  assert.match(url.pathname, /^\/storage\/v1\/object\/public\/photos\/reports\/[^/]+$/);
  assert.ok(
    pathHasImageExtension(url.pathname, expectedExt),
    `path ${url.pathname} does not use a ${expectedExt} extension`,
  );
  assert.equal(url.search, "");
  const pub = await fetch(json.url);
  assert.equal(pub.status, 200);
  assert.equal(pub.headers.get("content-disposition"), null);
  const served = pub.headers.get("content-type") || "";
  assert.equal(served.split(";")[0].trim().toLowerCase(), expectedType);
  assert.equal(scriptable(served), false);
  const body = Buffer.from(await pub.arrayBuffer());
  assert.deepEqual(body, bytes);
  assert.equal(uploads[0].contentType.split(";")[0].trim().toLowerCase(), expectedType);
  assert.ok(pathHasImageExtension(uploads[0].path, expectedExt));
  assert.ok(!uploads[0].path.endsWith(".html"));
  assert.ok(!uploads[0].path.endsWith(".svg"));
  assert.ok(!uploads[0].path.endsWith(".xhtml"));
}

serial("anonymous callers are rejected and nothing is stored", async () => {
  resetStore();
  const response = await POST(uploadRequest("note.html", "text/html", HTML_SCRIPT, undefined));
  assert.equal(response.status, 401);
  assert.equal(uploads.length, 0);
});

serial("an invalid session is rejected and nothing is stored", async () => {
  resetStore();
  const response = await POST(uploadRequest("note.html", "text/html", HTML_SCRIPT, "not-a-session"));
  assert.equal(response.status, 401);
  assert.equal(uploads.length, 0);
});

serial("a signed-in foreman cannot store an SVG document as image/svg+xml", async () => {
  await assertRefused("photo.svg", "image/svg+xml", SVG_SCRIPT);
});

serial("a signed-in foreman cannot store an SVG document by labeling it image/png", async () => {
  await assertRefused("photo.png", "image/png", SVG_SCRIPT);
});

serial("a signed-in foreman cannot store an SVG document by labeling it image/jpeg", async () => {
  await assertRefused("photo.jpg", "image/jpeg", SVG_SCRIPT);
});

serial("a signed-in foreman cannot store HTML as text/html", async () => {
  await assertRefused("note.html", "text/html", HTML_SCRIPT);
});

serial("a signed-in foreman cannot store XHTML as application/xhtml+xml", async () => {
  await assertRefused("note.xhtml", "application/xhtml+xml", XHTML_SCRIPT);
});

serial("a signed-in foreman cannot store SVG bytes with an empty content type and an html name", async () => {
  await assertRefused("note.html", "", SVG_SCRIPT);
});

serial("image bytes are stored with a server-chosen image type even if the caller says text/html", async () => {
  await assertImageStored("evil.html", "text/html", PNG_1X1, "image/png", "png");
});

serial("a png labeled image/svg+xml is stored as image/png with a png extension", async () => {
  await assertImageStored("evil.svg", "image/svg+xml", PNG_1X1, "image/png", "png");
});

serial("a png labeled image/jpeg and named photo.jpg is stored as image/png", async () => {
  await assertImageStored("photo.jpg", "image/jpeg", PNG_1X1, "image/png", "png");
});

serial("a real jpeg is publicly readable as image/jpeg", async () => {
  await assertImageStored("photo.jpg", "image/jpeg", JPEG_1X1, "image/jpeg", "jpeg");
});

serial("a real gif is publicly readable as image/gif", async () => {
  await assertImageStored("photo.gif", "image/gif", GIF_1X1, "image/gif", "gif");
});

serial("a real webp is publicly readable as image/webp", async () => {
  await assertImageStored("photo.webp", "image/webp", WEBP_1X1, "image/webp", "webp");
});

serial("an upload larger than 10 MiB is refused before anything is stored", async () => {
  const bytes = Buffer.alloc(MAX_IMAGE_BYTES + 1);
  JPEG_1X1.copy(bytes);
  await assertRefused("huge.jpg", "image/jpeg", bytes);
});
