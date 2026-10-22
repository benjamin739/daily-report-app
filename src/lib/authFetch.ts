import { supabase } from "@/lib/supabase";

/**
 * fetch() that attaches the current Supabase access token, so API routes
 * can verify who is calling.
 */
export async function authFetch(input: string, init: RequestInit = {}) {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const headers = new Headers(init.headers);
  if (session?.access_token) {
    headers.set("Authorization", `Bearer ${session.access_token}`);
  }
  return fetch(input, { ...init, headers });
}
