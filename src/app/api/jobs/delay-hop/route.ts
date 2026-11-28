import { NextRequest, NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import { executeDelayHop, getAppBaseUrl, getJobSecret } from "@/lib/cert-queue";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const secret = req.headers.get("x-job-secret") || "";
    if (secret !== getJobSecret()) {
      return NextResponse.json({ success: false, message: "Unauthorized hop request" }, { status: 401 });
    }

    const body = await req.json();
    const { orderId, remainingMs = 0, baseUrl } = body;

    if (!orderId) {
      return NextResponse.json({ success: false, message: "Missing orderId" }, { status: 400 });
    }

    const resolvedBase = getAppBaseUrl(baseUrl || req.nextUrl.origin);
    waitUntil(executeDelayHop(orderId, Number(remainingMs) || 0, resolvedBase));

    return NextResponse.json({
      success: true,
      queued: true,
      orderId,
      remainingMs,
    });
  } catch (err: any) {
    console.error("[DelayHop] Error:", err);
    return NextResponse.json({ success: false, message: err?.message || "Hop failed" }, { status: 500 });
  }
}
