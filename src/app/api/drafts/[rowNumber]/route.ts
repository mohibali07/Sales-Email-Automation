import { NextRequest, NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { SharedSheetsClient } from "@/lib/sheets";

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ rowNumber: string }> }
) {
  try {
    const user = await requireAuth();
    const { rowNumber: rowStr } = await context.params;
    const rowNumber = Number.parseInt(rowStr, 10);
    if (!Number.isFinite(rowNumber) || rowNumber < 2) {
      return NextResponse.json({ detail: "rowNumber must be >= 2." }, { status: 400 });
    }
    const body = (await req.json()) as { draft_subject?: string; draft_body?: string };
    const draftSubject = (body.draft_subject || "").trim();
    const draftBody = (body.draft_body || "").trim();
    if (!draftSubject || !draftBody) {
      return NextResponse.json({ detail: "Subject and body are required." }, { status: 400 });
    }

    const sheets = new SharedSheetsClient();
    await sheets.updateFields(user.assigned_tab, rowNumber, {
      draft_subject: draftSubject,
      draft_body: draftBody,
    });

    return NextResponse.json({
      saved: true,
      row_number: rowNumber,
      draft_subject: draftSubject,
      draft_body: draftBody,
    });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "Failed to save draft";
    return NextResponse.json({ detail: msg }, { status: 502 });
  }
}
