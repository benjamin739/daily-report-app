/**
 * Spec for admin authorization. These tests fail while role is taken from
 * user_metadata, which the signed-in user can edit, and pass once admin
 * access is decided only from app_metadata.role.
 *
 * Run:
 *   npx --yes tsx --tsconfig tsconfig.json --test tests/admin-role-metadata.test.ts
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { GoTrueStandin, seedUser } from "./support/gotrue-standin";

const FOREMAN_ID = "11111111-1111-4111-8111-111111111111";
const ADMIN_ID = "22222222-2222-4222-8222-222222222222";
const VICTIM_ID = "33333333-3333-4333-8333-333333333333";

const FOREMAN_EMAIL = "foreman@example.com";
const ADMIN_EMAIL = "admin@example.com";
const VICTIM_EMAIL = "victim@example.com";
const NEW_FOREMAN_EMAIL = "new-foreman@example.com";

const FOREMAN_PASSWORD = "placeholder-foreman-password";
const ADMIN_PASSWORD = "placeholder-admin-password";
const VICTIM_PASSWORD = "placeholder-victim-password";
const NEW_FOREMAN_PASSWORD = "placeholder-chosen-password";

const DATABASE_ID = "placeholder-database-id";
const CREW_NOTE = "North lot excavation";

const standin = new GoTrueStandin();
let browser: SupabaseClient;

const notionQueries: { path: string }[] = [];
const realFetch = globalThis.fetch.bind(globalThis);

function seedAccounts() {
  standin.reset([
    seedUser({
      id: FOREMAN_ID,
      email: FOREMAN_EMAIL,
      password: FOREMAN_PASSWORD,
      user_metadata: { role: "foreman", full_name: "Crew Lead" },
      app_metadata: { provider: "email", providers: ["email"], role: "foreman" },
    }),
    seedUser({
      id: ADMIN_ID,
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
      // The trusted role lives in app_metadata. user_metadata must not grant access.
      user_metadata: { role: "foreman", full_name: "Office Admin" },
      app_metadata: { provider: "email", providers: ["email"], role: "admin" },
    }),
    seedUser({
      id: VICTIM_ID,
      email: VICTIM_EMAIL,
      password: VICTIM_PASSWORD,
      user_metadata: { role: "foreman", full_name: "Other Crew" },
      app_metadata: { provider: "email", providers: ["email"], role: "foreman" },
    }),
  ]);
  notionQueries.length = 0;
}

function installNotionFetch() {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://api.notion.com/")) {
      const parsed = new URL(url);
      notionQueries.push({ path: parsed.pathname });
      standin.privileged.push({ op: "notion.query", notion_path: parsed.pathname });
      if (parsed.pathname === `/v1/databases/${DATABASE_ID}/query`) {
        return new Response(
          JSON.stringify({
            object: "list",
            results: [
              {
                object: "page",
                id: "page-crew-1",
                url: "https://www.notion.so/page-crew-1",
                properties: {
                  "Foreman Name": { rich_text: [{ plain_text: "Crew Lead" }] },
                  "Workers Hours": { rich_text: [{ plain_text: "8" }] },
                  "Workers Notes": { rich_text: [{ plain_text: CREW_NOTE }] },
                },
              },
            ],
            has_more: false,
            next_cursor: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ object: "error", message: "unexpected notion path" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(input, init);
  };
}

async function signIn(email: string, password: string): Promise<string> {
  const { data, error } = await browser.auth.signInWithPassword({ email, password });
  assert.equal(error, null, error?.message);
  assert.ok(data.session?.access_token);
  return data.session.access_token;
}

/**
 * The attack: the same browser client the app ships calls updateUser, which
 * PUTs `{ data: { role: "admin" } }` onto /auth/v1/user, then refreshes.
 */
async function escalateSignedInUser(): Promise<string> {
  const updated = await browser.auth.updateUser({ data: { role: "admin" } });
  assert.equal(updated.error, null, updated.error?.message);
  assert.equal(updated.data.user?.user_metadata?.role, "admin");
  assert.notEqual(updated.data.user?.app_metadata?.role, "admin");

  const refreshed = await browser.auth.refreshSession();
  assert.equal(refreshed.error, null, refreshed.error?.message);
  assert.equal(refreshed.data.user?.user_metadata?.role, "admin");
  assert.notEqual(refreshed.data.user?.app_metadata?.role, "admin");
  assert.ok(refreshed.data.session?.access_token);
  standin.clearPrivileged();
  notionQueries.length = 0;
  return refreshed.data.session.access_token;
}

function request(path: string, token: string | null, method: string, body?: unknown) {
  const headers = new Headers();
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("content-type", "application/json");
  return new NextRequest(new URL(path, "http://app.local"), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function jsonOf(res: Response) {
  return (await res.json()) as Record<string, unknown>;
}

describe("admin authorization ignores user-editable role metadata", () => {
  before(async () => {
    const base = await standin.listen();
    process.env.NEXT_PUBLIC_SUPABASE_URL = base;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "placeholder-anon-key";
    process.env.SUPABASE_SERVICE_ROLE_KEY = standin.serviceRoleKey();
    process.env.NOTION_API_KEY = "placeholder-notion-key";
    process.env.NOTION_DATABASE_ID = DATABASE_ID;
    installNotionFetch();
    browser = createClient(base, "placeholder-anon-key", {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  });

  after(async () => {
    globalThis.fetch = realFetch;
    await standin.close();
  });

  beforeEach(() => {
    seedAccounts();
  });

  it("a signed-in user cannot write app_metadata, which is the trusted role store", async () => {
    await signIn(FOREMAN_EMAIL, FOREMAN_PASSWORD);
    const { error } = await browser.auth.updateUser({
      app_metadata: { role: "admin" },
    } as { app_metadata: { role: string } });
    assert.ok(error, "GoTrue rejects user updates to app_metadata");
    const foreman = standin.users.get(FOREMAN_ID);
    assert.equal(foreman?.app_metadata.role, "foreman");
    assert.equal(foreman?.user_metadata.role, "foreman");
  });

  it("rejects a foreman who set user_metadata.role to admin on GET /api/admin/foremen", async () => {
    const { GET } = await import("../src/app/api/admin/foremen/route");
    await signIn(FOREMAN_EMAIL, FOREMAN_PASSWORD);
    const token = await escalateSignedInUser();
    const res = await GET(request("/api/admin/foremen", token, "GET"));
    assert.equal(res.status, 403);
    const body = await jsonOf(res);
    assert.equal(JSON.stringify(body).includes(ADMIN_EMAIL), false);
    assert.deepEqual(
      standin.privileged.map((call) => call.op),
      []
    );
  });

  it("rejects that foreman on POST /api/admin/foremen before any account is created", async () => {
    const { POST } = await import("../src/app/api/admin/foremen/route");
    await signIn(FOREMAN_EMAIL, FOREMAN_PASSWORD);
    const token = await escalateSignedInUser();
    const res = await POST(
      request("/api/admin/foremen", token, "POST", {
        email: NEW_FOREMAN_EMAIL,
        password: NEW_FOREMAN_PASSWORD,
        full_name: "Planted Login",
      })
    );
    assert.equal(res.status, 403);
    assert.equal(standin.byEmail(NEW_FOREMAN_EMAIL), undefined);
    assert.deepEqual(
      standin.privileged.map((call) => call.op),
      []
    );
  });

  it("rejects that foreman on DELETE /api/admin/foremen before any account is removed", async () => {
    const { DELETE } = await import("../src/app/api/admin/foremen/route");
    await signIn(FOREMAN_EMAIL, FOREMAN_PASSWORD);
    const token = await escalateSignedInUser();
    const res = await DELETE(request(`/api/admin/foremen?id=${VICTIM_ID}`, token, "DELETE"));
    assert.equal(res.status, 403);
    assert.ok(standin.users.has(VICTIM_ID));
    assert.ok(standin.users.has(ADMIN_ID));
    assert.deepEqual(
      standin.privileged.map((call) => call.op),
      []
    );
  });

  it("rejects that foreman on PATCH /api/admin/foremen before any role is changed", async () => {
    const { PATCH } = await import("../src/app/api/admin/foremen/route");
    await signIn(FOREMAN_EMAIL, FOREMAN_PASSWORD);
    const token = await escalateSignedInUser();
    const res = await PATCH(
      request("/api/admin/foremen", token, "PATCH", { id: VICTIM_ID, role: "admin" })
    );
    assert.equal(res.status, 403);
    const victim = standin.users.get(VICTIM_ID);
    assert.equal(victim?.app_metadata.role, "foreman");
    assert.equal(victim?.user_metadata.role, "foreman");
    assert.deepEqual(
      standin.privileged.map((call) => call.op),
      []
    );
  });

  it("rejects that foreman on GET /api/admin/reports before Notion is queried", async () => {
    const { GET } = await import("../src/app/api/admin/reports/route");
    await signIn(FOREMAN_EMAIL, FOREMAN_PASSWORD);
    const token = await escalateSignedInUser();
    const res = await GET(request("/api/admin/reports", token, "GET"));
    assert.equal(res.status, 403);
    const body = await jsonOf(res);
    assert.equal(JSON.stringify(body).includes(CREW_NOTE), false);
    assert.equal(notionQueries.length, 0);
    assert.deepEqual(
      standin.privileged.map((call) => call.op),
      []
    );
  });

  it("still rejects the foreman when the access token is sent again after the metadata write", async () => {
    const { GET: list } = await import("../src/app/api/admin/foremen/route");
    const { GET: reports } = await import("../src/app/api/admin/reports/route");
    await signIn(FOREMAN_EMAIL, FOREMAN_PASSWORD);
    const token = await escalateSignedInUser();
    // A second load of the same user still carries the attacker-written role.
    const again = await standin.users.get(FOREMAN_ID);
    assert.equal(again?.user_metadata.role, "admin");
    const listed = await list(request("/api/admin/foremen", token, "GET"));
    const reported = await reports(request("/api/admin/reports", token, "GET"));
    assert.equal(listed.status, 403);
    assert.equal(reported.status, 403);
    assert.equal(notionQueries.length, 0);
    assert.deepEqual(
      standin.privileged.map((call) => call.op),
      []
    );
  });

  it("allows listing, creating, deleting, and reading reports for an app_metadata admin", async () => {
    const foremen = await import("../src/app/api/admin/foremen/route");
    const reports = await import("../src/app/api/admin/reports/route");
    const token = await signIn(ADMIN_EMAIL, ADMIN_PASSWORD);
    const admin = standin.users.get(ADMIN_ID);
    assert.equal(admin?.app_metadata.role, "admin");
    assert.notEqual(admin?.user_metadata.role, "admin");
    standin.clearPrivileged();

    const listed = await foremen.GET(request("/api/admin/foremen", token, "GET"));
    assert.equal(listed.status, 200);
    const listedBody = await jsonOf(listed);
    const foremanRows = listedBody.foremen as { email: string }[];
    assert.ok(foremanRows.some((row) => row.email === FOREMAN_EMAIL));
    assert.deepEqual(standin.privileged.map((call) => call.op), ["listUsers"]);

    standin.clearPrivileged();
    const created = await foremen.POST(
      request("/api/admin/foremen", token, "POST", {
        email: NEW_FOREMAN_EMAIL,
        password: NEW_FOREMAN_PASSWORD,
        full_name: "New Crew",
      })
    );
    assert.equal(created.status, 200);
    const createdUser = standin.byEmail(NEW_FOREMAN_EMAIL);
    assert.ok(createdUser);
    assert.equal(createdUser?.app_metadata.role, "foreman");
    assert.equal(standin.privileged.at(-1)?.op, "createUser");
    assert.equal(standin.privileged.at(-1)?.email, NEW_FOREMAN_EMAIL);

    standin.clearPrivileged();
    const removed = await foremen.DELETE(
      request(`/api/admin/foremen?id=${VICTIM_ID}`, token, "DELETE")
    );
    assert.equal(removed.status, 200);
    assert.equal(standin.users.has(VICTIM_ID), false);
    assert.equal(standin.users.has(ADMIN_ID), true);
    assert.deepEqual(standin.privileged, [{ op: "deleteUser", id: VICTIM_ID }]);

    standin.clearPrivileged();
    const reported = await reports.GET(request("/api/admin/reports", token, "GET"));
    assert.equal(reported.status, 200);
    const reportedBody = await jsonOf(reported);
    assert.equal(JSON.stringify(reportedBody).includes(CREW_NOTE), true);
    assert.equal(notionQueries.length, 1);
    assert.equal(notionQueries[0]?.path, `/v1/databases/${DATABASE_ID}/query`);
  });

  it("changes another user's trusted role through app_metadata and acts on that user id", async () => {
    const { PATCH } = await import("../src/app/api/admin/foremen/route");
    const token = await signIn(ADMIN_EMAIL, ADMIN_PASSWORD);
    standin.clearPrivileged();
    const res = await PATCH(
      request("/api/admin/foremen", token, "PATCH", { id: VICTIM_ID, role: "admin" })
    );
    assert.equal(res.status, 200);
    const victim = standin.users.get(VICTIM_ID);
    assert.equal(victim?.app_metadata.role, "admin");
    const update = standin.privileged.find((call) => call.op === "updateUserById");
    assert.ok(update);
    assert.equal(update?.id, VICTIM_ID);
    assert.notEqual(update?.id, ADMIN_ID);
    assert.equal(update?.app_metadata?.role, "admin");

    // The promoted account can call an admin route. The old user_metadata role cannot.
    const promotedToken = await signIn(VICTIM_EMAIL, VICTIM_PASSWORD);
    const promoted = standin.users.get(VICTIM_ID);
    assert.equal(promoted?.app_metadata.role, "admin");
    standin.clearPrivileged();
    const { GET } = await import("../src/app/api/admin/foremen/route");
    const listed = await GET(request("/api/admin/foremen", promotedToken, "GET"));
    assert.equal(listed.status, 200);
  });

  it("does not treat a missing token as admin and performs no privileged call", async () => {
    const { GET } = await import("../src/app/api/admin/foremen/route");
    const res = await GET(request("/api/admin/foremen", null, "GET"));
    assert.equal(res.status, 401);
    assert.deepEqual(standin.privileged, []);
  });
});
