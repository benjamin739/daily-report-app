import { NextRequest, NextResponse } from "next/server";
import type { User } from "@supabase/supabase-js";
import { getServiceClient } from "@/lib/supabase";

type AuthResult =
  | { user: User; response?: undefined }
  | { user?: undefined; response: NextResponse };

/**
 * Verifies the Supabase access token sent as `Authorization: Bearer <token>`.
 * Returns the user, or a 401/403 response the route should return as-is.
 */
export async function requireUser(
  req: NextRequest,
  options: { admin?: boolean } = {}
): Promise<AuthResult> {
  const header = req.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";

  if (!token) {
    return { response: NextResponse.json({ error: "Not signed in" }, { status: 401 }) };
  }

  const { data, error } = await getServiceClient().auth.getUser(token);
  if (error || !data.user) {
    return {
      response: NextResponse.json({ error: "Session expired. Please sign in again." }, { status: 401 }),
    };
  }

  if (options.admin && data.user.user_metadata?.role !== "admin") {
    return { response: NextResponse.json({ error: "Admin access required" }, { status: 403 }) };
  }

  return { user: data.user };
}
