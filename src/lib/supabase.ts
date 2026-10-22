import { createClient, SupabaseClient } from "@supabase/supabase-js";

let _supabase: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient {
  if (!_supabase) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
    _supabase = createClient(url, key);
  }
  return _supabase;
}

// Client-side singleton — safe to use in components
export const supabase = {
  get auth() {
    return getSupabase().auth;
  },
  get storage() {
    return getSupabase().storage;
  },
};

/**
 * Turns a Supabase auth error into a user-facing message, separating a
 * genuine bad-credentials response from the backend being unreachable
 * (paused/deleted project, wrong URL, no network). Without this, a dead
 * backend shows up as "Invalid email or password" and looks like a typo.
 */
export function describeAuthError(
  error: { status?: number | null; name?: string; message?: string } | null
): string {
  if (!error) return "";
  const status = error.status ?? 0;
  const text = `${error.name ?? ""} ${error.message ?? ""}`.toLowerCase();
  const unreachable =
    status === 0 ||
    /retryable|failed to fetch|networkerror|network error|load failed|fetch/.test(text);
  if (unreachable) {
    return "Can’t reach the sign-in server. Your connection is fine, but the app’s backend isn’t responding (it may be paused or misconfigured). Please contact your administrator.";
  }
  return "Invalid email or password. Please try again.";
}

export function getServiceClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  return createClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}
