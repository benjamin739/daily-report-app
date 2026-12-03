/**
 * Local stand-in for the Supabase Auth (GoTrue) HTTP API this app calls.
 *
 * Behavior is taken from supabase/auth @ de07a71a7245e11076c5cc385afd6cd55b71ef76,
 * which is the server behind @supabase/auth-js 2.101.0 (the client this app locks):
 * - PUT /user merges JSON `data` into raw_user_meta_data (internal/api/user.go:239-242,
 *   internal/models/user.go:230-242) and rejects app_metadata unless the account's
 *   GoTrue role is the admin group (internal/api/user.go:100-104, internal/api/helpers.go:21-23,
 *   AdminGroupName default "admin" in internal/conf/configuration.go ApplyDefaults).
 * - GET /user verifies the bearer JWT, loads the user by `sub`, and returns that row
 *   (internal/api/auth.go:42-63 and 144-169, internal/api/user.go:64-78).
 * - Password grant looks the user up by email and issues a session only when the
 *   password matches (internal/api/token.go:70-259, internal/models/user.go:529-568).
 * - Admin routes require a service-role JWT (internal/api/auth.go:79-91,
 *   AdminRoles default service_role / supabase_admin) and apply user_metadata /
 *   app_metadata the same way (internal/api/admin.go:364-373 and 492-563).
 *
 * Password checks use scrypt instead of GoTrue's bcrypt. The decision is the same:
 * a session is issued only when the presented password matches the stored secret.
 */
import { createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const JWT_SIGNING_SECRET = "placeholder-jwt-signing-secret";

const ADMIN_ROLES = new Set(["service_role", "supabase_admin"]);
const ADMIN_GROUP_NAME = "admin";

export type StoredUser = {
  id: string;
  aud: string;
  /** GoTrue auth.users.role column, not user_metadata.role. */
  role: string;
  email: string;
  created_at: string;
  email_confirmed: boolean;
  password_hash: string;
  user_metadata: Record<string, unknown>;
  app_metadata: Record<string, unknown>;
  session_id: string;
};

export type PrivilegedCall = {
  op: "listUsers" | "createUser" | "getUserById" | "updateUserById" | "deleteUser" | "notion.query";
  id?: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
  app_metadata?: Record<string, unknown>;
  notion_path?: string;
};

type Session = { id: string; user_id: string };

function b64url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  return buf.toString("base64url");
}

function signJwt(payload: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const signature = createHmac("sha256", JWT_SIGNING_SECRET).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

function verifyJwt(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const expected = createHmac("sha256", JWT_SIGNING_SECRET).update(`${parts[0]}.${parts[1]}`).digest();
  const actual = Buffer.from(parts[2], "base64url");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof payload.exp === "number" && payload.exp <= Math.floor(Date.now() / 1000)) return null;
  return payload;
}

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `scrypt:${salt.toString("base64url")}:${hash.toString("base64url")}`;
}

function passwordMatches(password: string, stored: string): boolean {
  const [alg, salt, hash] = stored.split(":");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const actual = scryptSync(password, Buffer.from(salt, "base64url"), 32);
  const expected = Buffer.from(hash, "base64url");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Mirrors models.User.UpdateUserMetaData / UpdateAppMetaData. */
function mergeMeta(
  current: Record<string, unknown> | null | undefined,
  updates: Record<string, unknown>
): Record<string, unknown> {
  if (current == null) return { ...updates };
  const next = { ...current };
  for (const [key, value] of Object.entries(updates)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

function publicUser(user: StoredUser) {
  return {
    id: user.id,
    aud: user.aud,
    role: user.role,
    email: user.email,
    email_confirmed_at: user.email_confirmed ? user.created_at : null,
    created_at: user.created_at,
    updated_at: user.created_at,
    user_metadata: user.user_metadata,
    app_metadata: user.app_metadata,
    is_anonymous: false,
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

function authError(res: ServerResponse, status: number, errorCode: string, msg: string) {
  send(res, status, { code: errorCode, error_code: errorCode, msg, error: "invalid_grant", error_description: msg });
}

export class GoTrueStandin {
  readonly users = new Map<string, StoredUser>();
  readonly sessions = new Map<string, Session>();
  readonly refreshTokens = new Map<string, string>();
  readonly privileged: PrivilegedCall[] = [];
  private server = createServer((req, res) => {
    void this.handle(req, res);
  });

  url = "";

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
    return this.url;
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  clearPrivileged() {
    this.privileged.length = 0;
  }

  reset(seed: StoredUser[]) {
    this.users.clear();
    this.sessions.clear();
    this.refreshTokens.clear();
    this.clearPrivileged();
    for (const user of seed) {
      this.sessions.set(user.session_id, { id: user.session_id, user_id: user.id });
      this.users.set(user.id, {
        ...user,
        user_metadata: { ...user.user_metadata },
        app_metadata: { ...user.app_metadata },
      });
    }
  }

  byEmail(email: string): StoredUser | undefined {
    const needle = email.toLowerCase();
    return [...this.users.values()].find((user) => user.email === needle);
  }

  private issueSession(user: StoredUser) {
    const sessionId = randomUUID();
    user.session_id = sessionId;
    this.sessions.set(sessionId, { id: sessionId, user_id: user.id });
    const refresh = randomBytes(32).toString("base64url");
    this.refreshTokens.set(refresh, user.id);
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const access_token = signJwt({
      sub: user.id,
      aud: user.aud,
      role: user.role,
      session_id: sessionId,
      exp,
      iat: exp - 3600,
    });
    return {
      access_token,
      token_type: "bearer",
      expires_in: 3600,
      expires_at: exp,
      refresh_token: refresh,
      user: publicUser(user),
    };
  }

  serviceRoleKey(): string {
    const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 365;
    return signJwt({ role: "service_role", iss: "gotrue-standin", exp, iat: exp - 60 });
  }

  private bearer(req: IncomingMessage): string {
    const header = req.headers.authorization || "";
    return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  }

  /** GET/PUT /user: authenticateBearerToken + maybeLoadUserOrSession. */
  private userFromAccessToken(token: string): { user?: StoredUser; status?: number; msg?: string; code?: string } {
    const claims = verifyJwt(token);
    if (!claims) return { status: 403, code: "bad_jwt", msg: "invalid JWT" };
    const sub = claims.sub;
    if (typeof sub !== "string" || !/^[0-9a-f-]{36}$/i.test(sub)) {
      return { status: 400, code: "bad_jwt", msg: "invalid claim: sub claim must be a UUID" };
    }
    const aud = claims.aud;
    if (aud !== "authenticated") {
      return { status: 400, code: "validation_failed", msg: "Token audience doesn't match request audience" };
    }
    const user = this.users.get(sub);
    if (!user) return { status: 403, code: "user_not_found", msg: "User from sub claim in JWT does not exist" };
    const sessionId = claims.session_id;
    if (typeof sessionId === "string" && sessionId.length > 0) {
      const session = this.sessions.get(sessionId);
      if (!session || session.user_id !== user.id) {
        return { status: 403, code: "session_not_found", msg: "Session from session_id claim in JWT does not exist" };
      }
    }
    return { user };
  }

  private requireServiceRole(req: IncomingMessage): { ok: true } | { ok: false; status: number; msg: string } {
    const claims = verifyJwt(this.bearer(req));
    if (!claims || typeof claims.role !== "string" || !ADMIN_ROLES.has(claims.role)) {
      return { ok: false, status: 403, msg: "User not allowed" };
    }
    return { ok: true };
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const url = new URL(req.url || "/", this.url);
      const path = url.pathname.replace(/\/$/, "") || "/";
      const method = req.method || "GET";

      if (method === "POST" && path === "/auth/v1/token") {
        await this.token(url, req, res);
        return;
      }
      if (path === "/auth/v1/user" && (method === "GET" || method === "PUT")) {
        await this.userEndpoint(method, req, res);
        return;
      }
      if (path === "/auth/v1/admin/users" && method === "GET") {
        this.adminList(req, res);
        return;
      }
      if (path === "/auth/v1/admin/users" && method === "POST") {
        await this.adminCreate(req, res);
        return;
      }
      const adminUser = path.match(/^\/auth\/v1\/admin\/users\/([0-9a-f-]{36})$/i);
      if (adminUser) {
        await this.adminOne(method, adminUser[1], req, res);
        return;
      }
      send(res, 404, { msg: `no stand-in route for ${method} ${path}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : "stand-in error";
      send(res, 500, { msg: message });
    }
  }

  private async token(url: URL, req: IncomingMessage, res: ServerResponse) {
    const grant = url.searchParams.get("grant_type");
    const raw = await readBody(req);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

    if (grant === "password") {
      const email = typeof body.email === "string" ? body.email.toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!email || !password) {
        authError(res, 400, "validation_failed", "missing email or phone");
        return;
      }
      const user = this.byEmail(email);
      if (!user || !user.password_hash || !passwordMatches(password, user.password_hash)) {
        authError(res, 400, "invalid_credentials", "Invalid login credentials");
        return;
      }
      if (!user.email_confirmed) {
        authError(res, 400, "email_not_confirmed", "Email not confirmed");
        return;
      }
      send(res, 200, this.issueSession(user));
      return;
    }

    if (grant === "refresh_token") {
      const refresh = typeof body.refresh_token === "string" ? body.refresh_token : "";
      const userId = this.refreshTokens.get(refresh);
      const user = userId ? this.users.get(userId) : undefined;
      if (!user) {
        authError(res, 400, "invalid_credentials", "Invalid Refresh Token");
        return;
      }
      this.refreshTokens.delete(refresh);
      send(res, 200, this.issueSession(user));
      return;
    }

    authError(res, 400, "invalid_credentials", "unsupported_grant_type");
  }

  private async userEndpoint(method: string, req: IncomingMessage, res: ServerResponse) {
    const loaded = this.userFromAccessToken(this.bearer(req));
    if (!loaded.user) {
      authError(res, loaded.status || 401, loaded.code || "no_authorization", loaded.msg || "not signed in");
      return;
    }
    const user = loaded.user;
    if (method === "GET") {
      send(res, 200, publicUser(user));
      return;
    }

    const raw = await readBody(req);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    // internal/api/user.go:100-104 — app_metadata is not user-writable.
    if (body.app_metadata != null && user.role !== ADMIN_GROUP_NAME) {
      authError(res, 403, "not_admin", "Updating app_metadata requires admin privileges");
      return;
    }
    if (body.data != null && typeof body.data === "object") {
      user.user_metadata = mergeMeta(user.user_metadata, body.data as Record<string, unknown>);
    }
    if (body.app_metadata != null && typeof body.app_metadata === "object" && user.role === ADMIN_GROUP_NAME) {
      user.app_metadata = mergeMeta(user.app_metadata, body.app_metadata as Record<string, unknown>);
    }
    send(res, 200, publicUser(user));
  }

  private adminList(req: IncomingMessage, res: ServerResponse) {
    const gate = this.requireServiceRole(req);
    if (!gate.ok) {
      authError(res, gate.status, "not_admin", gate.msg);
      return;
    }
    this.privileged.push({ op: "listUsers" });
    send(res, 200, { users: [...this.users.values()].map(publicUser), aud: "authenticated" });
  }

  private async adminCreate(req: IncomingMessage, res: ServerResponse) {
    const gate = this.requireServiceRole(req);
    if (!gate.ok) {
      authError(res, gate.status, "not_admin", gate.msg);
      return;
    }
    const raw = await readBody(req);
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const email = typeof body.email === "string" ? body.email.toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!email) {
      authError(res, 400, "validation_failed", "Cannot create a user without either an email or phone");
      return;
    }
    if (this.byEmail(email)) {
      authError(res, 422, "email_exists", "A user with this email address has already been registered");
      return;
    }
    const userMetadata =
      body.user_metadata && typeof body.user_metadata === "object"
        ? { ...(body.user_metadata as Record<string, unknown>) }
        : {};
    let appMetadata: Record<string, unknown> = { provider: "email", providers: ["email"] };
    if (body.app_metadata && typeof body.app_metadata === "object") {
      appMetadata = mergeMeta(appMetadata, body.app_metadata as Record<string, unknown>);
    }
    const user: StoredUser = {
      id: randomUUID(),
      aud: "authenticated",
      role: "authenticated",
      email,
      created_at: new Date().toISOString(),
      email_confirmed: body.email_confirm !== false,
      password_hash: password ? hashPassword(password) : "",
      user_metadata: userMetadata,
      app_metadata: appMetadata,
      session_id: randomUUID(),
    };
    this.users.set(user.id, user);
    this.sessions.set(user.session_id, { id: user.session_id, user_id: user.id });
    this.privileged.push({
      op: "createUser",
      id: user.id,
      email: user.email,
      user_metadata: user.user_metadata,
      app_metadata: user.app_metadata,
    });
    send(res, 200, publicUser(user));
  }

  private async adminOne(method: string, id: string, req: IncomingMessage, res: ServerResponse) {
    const gate = this.requireServiceRole(req);
    if (!gate.ok) {
      authError(res, gate.status, "not_admin", gate.msg);
      return;
    }
    const user = this.users.get(id);
    if (!user) {
      authError(res, 404, "user_not_found", "User not found");
      return;
    }
    if (method === "GET") {
      this.privileged.push({ op: "getUserById", id });
      send(res, 200, publicUser(user));
      return;
    }
    if (method === "DELETE") {
      this.privileged.push({ op: "deleteUser", id });
      this.users.delete(id);
      for (const [sessionId, session] of this.sessions) {
        if (session.user_id === id) this.sessions.delete(sessionId);
      }
      send(res, 200, {});
      return;
    }
    if (method === "PUT") {
      const raw = await readBody(req);
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (body.user_metadata && typeof body.user_metadata === "object") {
        user.user_metadata = mergeMeta(user.user_metadata, body.user_metadata as Record<string, unknown>);
      }
      if (body.app_metadata && typeof body.app_metadata === "object") {
        user.app_metadata = mergeMeta(user.app_metadata, body.app_metadata as Record<string, unknown>);
      }
      this.privileged.push({
        op: "updateUserById",
        id,
        user_metadata: { ...user.user_metadata },
        app_metadata: { ...user.app_metadata },
      });
      send(res, 200, publicUser(user));
      return;
    }
    send(res, 405, { msg: "method not allowed" });
  }
}

export function seedUser(input: {
  id: string;
  email: string;
  password: string;
  user_metadata: Record<string, unknown>;
  app_metadata: Record<string, unknown>;
}): StoredUser {
  return {
    id: input.id,
    aud: "authenticated",
    role: "authenticated",
    email: input.email.toLowerCase(),
    created_at: "2024-01-01T00:00:00.000Z",
    email_confirmed: true,
    password_hash: hashPassword(input.password),
    user_metadata: input.user_metadata,
    app_metadata: input.app_metadata,
    session_id: randomUUID(),
  };
}
