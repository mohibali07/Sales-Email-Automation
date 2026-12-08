import { NextRequest, NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { getUserJobRunner, JobCommand } from "@/lib/jobs";

const VALID_COMMANDS = new Set<JobCommand>(["RESEARCH", "SEND", "CHECK", "FOLLOWUP"]);

export async function POST(req: NextRequest) {
  try {
    const user = await requireAuth();
    const body = (await req.json()) as {
      command?: JobCommand;
      limit?: number;
      force?: boolean;
    };
    if (!body.command || !VALID_COMMANDS.has(body.command)) {
      return NextResponse.json({ detail: "Invalid job command." }, { status: 400 });
    }
    const runner = getUserJobRunner(user.id);
    const status = runner.start({
      command: body.command,
      limit: body.limit,
      force: body.force,
    });
    return NextResponse.json(status);
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "Could not start job";
    const code = msg.includes("already running") ? 409 : 400;
    return NextResponse.json({ detail: msg }, { status: code });
  }
}
