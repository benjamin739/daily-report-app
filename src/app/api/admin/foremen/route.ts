import { NextRequest, NextResponse } from "next/server";
import { getServiceClient } from "@/lib/supabase";
import { requireUser } from "@/lib/auth";

export async function GET(req: NextRequest) {
  const auth = await requireUser(req, { admin: true });
  if (auth.response) return auth.response;

  try {
    const supabase = getServiceClient();
    const { data, error } = await supabase.auth.admin.listUsers();

    if (error) throw error;

    const toAccount = (u: (typeof data.users)[number]) => ({
      id: u.id,
      email: u.email || "",
      full_name: u.user_metadata?.full_name || u.user_metadata?.name || u.email || "",
      created_at: u.created_at,
    });
    const foremen = data.users.filter((u) => u.user_metadata?.role === "foreman").map(toAccount);
    const admins = data.users.filter((u) => u.user_metadata?.role === "admin").map(toAccount);

    return NextResponse.json({ foremen, admins });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to fetch foremen";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireUser(req, { admin: true });
  if (auth.response) return auth.response;

  try {
    const { email, password, full_name } = await req.json();

    if (!email || !password || !full_name) {
      return NextResponse.json(
        { error: "Email, password, and name are required" },
        { status: 400 }
      );
    }

    const supabase = getServiceClient();
    const { error } = await supabase.auth.admin.createUser({
      email,
      password,
      user_metadata: { role: "foreman", full_name },
      email_confirm: true,
    });

    if (error) throw error;

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to create foreman";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const auth = await requireUser(req, { admin: true });
  if (auth.response) return auth.response;

  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "User ID required" }, { status: 400 });
    }
    if (id === auth.user.id) {
      return NextResponse.json({ error: "You can't remove your own account" }, { status: 400 });
    }

    const supabase = getServiceClient();
    const { error } = await supabase.auth.admin.deleteUser(id);

    if (error) throw error;

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to delete foreman";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// Switch an account between foreman and admin.
export async function PATCH(req: NextRequest) {
  const auth = await requireUser(req, { admin: true });
  if (auth.response) return auth.response;

  try {
    const { id, role } = await req.json();

    if (!id || (role !== "admin" && role !== "foreman")) {
      return NextResponse.json({ error: "User ID and a valid role are required" }, { status: 400 });
    }
    if (id === auth.user.id) {
      return NextResponse.json({ error: "You can't change your own role" }, { status: 400 });
    }

    const supabase = getServiceClient();
    const { data: existing, error: getError } = await supabase.auth.admin.getUserById(id);
    if (getError) throw getError;

    const { error } = await supabase.auth.admin.updateUserById(id, {
      user_metadata: { ...existing.user.user_metadata, role },
    });
    if (error) throw error;

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to update role";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
