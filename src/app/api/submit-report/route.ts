import { NextRequest, NextResponse } from "next/server";
import { createDailyReport } from "@/lib/notion";
import { requireUser } from "@/lib/auth";

export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (auth.response) return auth.response;

  try {
    const body = await req.json();

    const {
      date,
      projectName,
      status,
      activity,
      foremanName,
      workersNames,
      workersHours,
      subcontractors,
      workersNotes,
      tools,
      tomorrowsGoal,
      unforeseen,
      safetyMeeting,
      pictureUrls,
      signSheetUrl,
    } = body;

    if (!date || !projectName || !status) {
      return NextResponse.json(
        { error: "Date, project name, and status are required" },
        { status: 400 }
      );
    }

    await createDailyReport({
      date,
      projectName,
      status: status || "",
      activity: activity || "",
      foremanName: foremanName || "",
      workersNames: workersNames || "",
      workersHours: workersHours || "",
      subcontractors: subcontractors || "",
      workersNotes: workersNotes || "",
      tools: tools || "",
      tomorrowsGoal: tomorrowsGoal || "",
      unforeseen: unforeseen || "",
      safetyMeeting: !!safetyMeeting,
      pictureUrls: pictureUrls || [],
      signSheetUrl: signSheetUrl || "",
    });

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    console.error("Submit report error:", err);
    const message = err instanceof Error ? err.message : "Failed to submit report";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
