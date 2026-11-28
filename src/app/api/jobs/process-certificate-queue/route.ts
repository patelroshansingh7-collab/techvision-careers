import { NextRequest, NextResponse } from "next/server";
import {
  getJobSecret,
  processCertificateJob,
  processDueCertificateJobs,
} from "@/lib/cert-queue";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isAuthorized(req: NextRequest): boolean {
  const expected = getJobSecret();
  const headerSecret = req.headers.get("x-job-secret") || "";
  const authHeader = req.headers.get("authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const querySecret = req.nextUrl.searchParams.get("secret") || "";
  const hasQstashSig = Boolean(req.headers.get("upstash-signature"));
  const isVercelCron = Boolean(req.headers.get("x-vercel-cron"));

  return (
    headerSecret === expected ||
    bearer === expected ||
    querySecret === expected ||
    isVercelCron ||
    hasQstashSig
  );
}

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
  }

  try {
    const orderId = req.nextUrl.searchParams.get("orderId");
    const force = req.nextUrl.searchParams.get("force") === "true";

    if (orderId) {
      const result = await processCertificateJob(orderId, { forceImmediate: force });
      return NextResponse.json({ ...result });
    }

    const processed = await processDueCertificateJobs();
    return NextResponse.json({
      success: true,
      processedCount: processed,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error("[ProcessQueue GET] Error:", err);
    return NextResponse.json({ success: false, message: err?.message || "Queue error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const orderId = body?.orderId as string | undefined;
    const force = Boolean(body?.forceImmediate);

    if (orderId) {
      const result = await processCertificateJob(orderId, { forceImmediate: force });
      return NextResponse.json({ ...result });
    }

    const processed = await processDueCertificateJobs();
    return NextResponse.json({
      success: true,
      processedCount: processed,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error("[ProcessQueue POST] Error:", err);
    return NextResponse.json({ success: false, message: err?.message || "Queue error" }, { status: 500 });
  }
}
