import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";

/**
 * Spec for the daily-report impersonation bug.
 *
 * A signed-in caller can post /api/submit-report with foremanName (and
 * foremanEmail) set to somebody else. The handler must ignore those fields
 * and store a foreman identity taken from the account requireUser already
 * resolved for that bearer token:
 *   - a non-empty app_metadata display name (full_name, name, or display_name), or
 *   - the account email.
 * user_metadata is not an acceptable source: the account holder can change it
 * through the auth client's updateUser({ data }) path. The value asserted here
 * is the Foreman Name property on the Notion pages.create request, which is
 * the body the Notion client sends after createDailyReport builds it.
 *
 * These tests fail while the handler copies foremanName from the JSON body.
 *
 * Reviewed and not covered, because they do not write a daily report:
 *   - src/app/api/admin/reports/route.ts (read only)
 *   - src/app/api/upload-photo/route.ts (photo upload, no foreman field)
 *   - src/app/api/admin/foremen/route.ts (account management, not a report)
 *   - src/app/report/page.tsx (sends the body this API must stop trusting)
 */

const SUPABASE_URL = "http://supabase.test";
const DATABASE_ID = "test-database-id";

process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
process.env.NOTION_API_KEY = "test-notion-key";
process.env.NOTION_DATABASE_ID = DATABASE_ID;

type Account = {
  id: string;
  email: string;
  app_metadata: Record<string, unknown>;
  user_metadata: Record<string, unknown>;
};

const accounts = new Map<string, Account>();

const foremanA: Account = {
  id: "user-foreman-a",
  email: "foreman.a@example.test",
  app_metadata: { provider: "email", providers: ["email"] },
  user_metadata: { role: "foreman", full_name: "Name The Account Holder Typed" },
};

const foremanB: Account = {
  id: "user-foreman-b",
  email: "foreman.b@example.test",
  app_metadata: {
    provider: "email",
    providers: ["email"],
    full_name: "Foreman B",
  },
  user_metadata: { role: "foreman", full_name: "Foreman A" },
};

accounts.set("token-foreman-a", foremanA);
accounts.set("token-foreman-b", foremanB);

type NotionCall = { url: string; method: string; body: Record<string, unknown> };
const notionCalls: NotionCall[] = [];

function jsonResponse(status: number, body: unknown): Response {
  const text = JSON.stringify(body);
  return new Response(text, {
    status,
    headers: { "content-type": "application/json" },
  });
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  );
  const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();

  if (url.origin === SUPABASE_URL && url.pathname === "/auth/v1/user" && method === "GET") {
    const header = new Headers(init?.headers);
    const authorization = header.get("authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    const account = accounts.get(token);
    if (!account) {
      return jsonResponse(401, { message: "invalid token" });
    }
    return jsonResponse(200, {
      id: account.id,
      aud: "authenticated",
      role: "authenticated",
      email: account.email,
      app_metadata: account.app_metadata,
      user_metadata: account.user_metadata,
    });
  }

  if (url.origin === "https://api.notion.com" && url.pathname === "/v1/pages" && method === "POST") {
    const raw = typeof init?.body === "string" ? init.body : "{}";
    const body = JSON.parse(raw) as Record<string, unknown>;
    notionCalls.push({ url: url.href, method, body });
    return jsonResponse(200, { object: "page", id: "test-page-id" });
  }

  return originalFetch(input, init);
};

const { POST } = await import("../src/app/api/submit-report/route.ts");

function acceptableForemanNames(account: Account): string[] {
  const names: string[] = [];
  for (const key of ["full_name", "name", "display_name"] as const) {
    const value = account.app_metadata[key];
    if (typeof value === "string" && value.trim().length > 0) names.push(value);
  }
  if (account.email.trim().length > 0) names.push(account.email);
  return names;
}

function richText(property: unknown): string {
  if (!property || typeof property !== "object") return "";
  const parts = (property as { rich_text?: unknown }).rich_text;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as { text?: { content?: unknown }; plain_text?: unknown }).text;
      if (typeof text?.content === "string") return text.content;
      const plain = (part as { plain_text?: unknown }).plain_text;
      return typeof plain === "string" ? plain : "";
    })
    .join("");
}

function reportBody(overrides: Record<string, unknown> = {}) {
  return {
    date: "2026-12-03",
    projectName: "City Hall Interior Renovation / Signal Hill",
    status: "Working Day",
    activity: "Framed the north wall",
    workersNames: "Alex Rivera (Carpentry)",
    workersHours: "Alex Rivera (Carpentry) — 7:00 AM to 3:30 PM (8h)",
    subcontractors: "",
    workersNotes: "",
    tools: "Circular saw",
    tomorrowsGoal: "Hang drywall",
    unforeseen: "",
    safetyMeeting: true,
    pictureUrls: [] as string[],
    signSheetUrl: "",
    ...overrides,
  };
}

async function submit(token: string | null, payload: Record<string, unknown>) {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const request = new NextRequest("http://localhost/api/submit-report", {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const before = notionCalls.length;
  const response = await POST(request);
  const created = notionCalls.slice(before);
  return { response, created, body: await response.json() };
}

function assertAttributedTo(account: Account, created: NotionCall[], payload: Record<string, unknown>) {
  assert.equal(created.length, 1, "the signed-in caller still files exactly one daily report");
  const page = created[0].body;
  assert.deepEqual(page.parent, { database_id: DATABASE_ID });
  const properties = page.properties as Record<string, unknown>;
  const stored = richText(properties["Foreman Name"]);
  const allowed = acceptableForemanNames(account);
  assert.ok(
    allowed.includes(stored),
    `Foreman Name ${JSON.stringify(stored)} must be the authenticated account (${allowed.join(" or ")}), not the request body`
  );
  assert.equal(richText(properties["Workers Hours"]), payload.workersHours);
  assert.equal(richText(properties["Project Name"]), payload.projectName);
  assert.deepEqual(properties["Safety Meeting"], { checkbox: true });
  assert.deepEqual(properties.Date, { date: { start: payload.date } });
}

test("a signed-in foreman cannot store a coworker's name on the daily report", async () => {
  const payload = reportBody({
    foremanName: "Foreman B",
    foremanEmail: foremanB.email,
  });
  const { response, created, body } = await submit("token-foreman-a", payload);
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assertAttributedTo(foremanA, created, payload);
  assert.notEqual(richText((created[0].body.properties as Record<string, unknown>)["Foreman Name"]), "Foreman B");
  assert.notEqual(
    richText((created[0].body.properties as Record<string, unknown>)["Foreman Name"]),
    foremanA.user_metadata.full_name
  );
});

test("app_metadata display name or email is stored when both the body and user_metadata name a different person", async () => {
  const payload = reportBody({
    foremanName: "Foreman A",
    foremanEmail: foremanA.email,
  });
  const { response, created, body } = await submit("token-foreman-b", payload);
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assertAttributedTo(foremanB, created, payload);
});

test("each token's report is attributed to that token's account", async () => {
  const asA = await submit(
    "token-foreman-a",
    reportBody({ foremanName: foremanB.email, foremanEmail: foremanB.email })
  );
  const asB = await submit(
    "token-foreman-b",
    reportBody({ foremanName: foremanA.email, foremanEmail: foremanA.email })
  );
  assert.equal(asA.response.status, 200);
  assert.equal(asB.response.status, 200);
  assertAttributedTo(foremanA, asA.created, reportBody());
  assertAttributedTo(foremanB, asB.created, reportBody());
  const nameA = richText((asA.created[0].body.properties as Record<string, unknown>)["Foreman Name"]);
  const nameB = richText((asB.created[0].body.properties as Record<string, unknown>)["Foreman Name"]);
  assert.notEqual(nameA, nameB);
});

test("omitting foremanName still records the authenticated account", async () => {
  const payload = reportBody();
  const { response, created, body } = await submit("token-foreman-a", payload);
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assertAttributedTo(foremanA, created, payload);
  assert.notEqual(richText((created[0].body.properties as Record<string, unknown>)["Foreman Name"]), "");
});

test("a request with no session does not create a Notion page", async () => {
  const { response, created, body } = await submit(null, reportBody({ foremanName: "Foreman B" }));
  assert.equal(response.status, 401);
  assert.equal(created.length, 0);
  assert.equal(body.success, undefined);
});

test("a rejected token does not create a Notion page", async () => {
  const { response, created } = await submit("token-nobody", reportBody({ foremanName: "Foreman B" }));
  assert.equal(response.status, 401);
  assert.equal(created.length, 0);
});
