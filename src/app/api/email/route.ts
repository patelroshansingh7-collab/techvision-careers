import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { memoryStore } from "@/lib/store";
import { sendCertificateIssuedNotifications } from "@/lib/email";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: NextRequest) {
  try {
    const { certNo, email } = await req.json();

    if (!certNo) {
      return NextResponse.json(
        { success: false, message: "Certificate number is required" },
        { status: 400 }
      );
    }

    await memoryStore.syncFromCloud().catch(() => {});
    let enr = memoryStore.getEnrollmentByCertNo(certNo);

    if (!enr) {
      try {
        const dbCert = await prisma.certificate.findUnique({
          where: { certNo },
          include: { enrollment: { include: { course: true, user: true } } },
        });
        if (dbCert?.enrollment) {
          const e = dbCert.enrollment;
          const result = await sendCertificateIssuedNotifications({
            userName: e.userName,
            userEmail: email || e.user?.email,
            courseTitle: e.course?.title || "Engineering Internship",
            orderId: e.orderId,
            certNo: dbCert.certNo,
            startDate: e.startDate,
            endDate: e.endDate,
            issuedAt: dbCert.issuedAt,
            mode: e.mode,
          });
          return NextResponse.json({
            success: result.success,
            message: result.success
              ? `Certificate #${certNo} PDF sent to ${result.recipient}`
              : result.error || "Email dispatch failed",
          });
        }
      } catch (e) {}
    }

    if (!enr) {
      return NextResponse.json(
        { success: false, message: `Certificate #${certNo} not found` },
        { status: 404 }
      );
    }

    const result = await sendCertificateIssuedNotifications({
      userName: enr.userName,
      userEmail: email || enr.userEmail,
      courseTitle: enr.course?.title || "Engineering Internship",
      orderId: enr.orderId,
      certNo: enr.certificate?.certNo || certNo,
      startDate: enr.startDate,
      endDate: enr.endDate,
      issuedAt: enr.certificate?.issuedAt,
      mode: enr.mode,
    });

    return NextResponse.json({
      success: result.success,
      message: result.success
        ? `Certificate #${certNo} PDF sent to ${result.recipient}`
        : result.error || "Email dispatch failed",
    });
  } catch (error) {
    console.error("Email API error:", error);
    return NextResponse.json(
      { success: false, message: "Email dispatch failed" },
      { status: 500 }
    );
  }
}