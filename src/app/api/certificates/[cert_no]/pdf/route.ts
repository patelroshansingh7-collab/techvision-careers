import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { memoryStore } from "@/lib/store";
import { generateCertificatePdfBuffer } from "@/lib/certificate-pdf";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(
  req: NextRequest,
  { params }: { params: { cert_no: string } }
) {
  try {
    const rawCert = decodeURIComponent(params.cert_no || "").trim();
    const cleanCert = rawCert
      .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-")
      .toUpperCase()
      .trim();

    if (!cleanCert) {
      return NextResponse.json({ success: false, message: "Certificate number is required" }, { status: 400 });
    }

    let certPayload: any = null;

    // 1. Check Prisma DB
    try {
      const cert = await prisma.certificate.findFirst({
        where: {
          OR: [{ certNo: cleanCert }, { certNo: rawCert }],
        },
        include: {
          enrollment: {
            include: { course: true },
          },
        },
      });
      if (cert && cert.enrollment) {
        certPayload = {
          certNo: cert.certNo,
          internName: cert.enrollment.userName,
          courseTitle: cert.enrollment.course?.title || "Engineering Internship Program",
          startDate: cert.enrollment.startDate,
          endDate: cert.enrollment.endDate,
          issuedAt: cert.issuedAt,
          mode: cert.enrollment.mode || "Online",
        };
      }
    } catch (e) {
      console.warn("Prisma PDF lookup bypassed:", e);
    }

    // 2. Check Memory Store / Cloud Bins
    if (!certPayload) {
      let memEnr =
        memoryStore.getEnrollmentByCertNo(cleanCert) ||
        memoryStore.getEnrollmentByCertNo(rawCert);
      if (!memEnr) {
        await memoryStore.syncFromCloud(true).catch(() => {});
        memEnr =
          memoryStore.getEnrollmentByCertNo(cleanCert) ||
          memoryStore.getEnrollmentByCertNo(rawCert);
      }

      if (memEnr && memEnr.certificate) {
        certPayload = {
          certNo: memEnr.certificate.certNo,
          internName: memEnr.userName,
          courseTitle: memEnr.course?.title || "Engineering Internship Program",
          startDate: memEnr.startDate,
          endDate: memEnr.endDate,
          issuedAt: memEnr.certificate.issuedAt,
          mode: memEnr.mode || "Online",
        };
      }
    }

    if (!certPayload) {
      return NextResponse.json(
        { success: false, message: `Certificate ${rawCert} not found` },
        { status: 404 }
      );
    }

    const { buffer, fileName } = await generateCertificatePdfBuffer(certPayload);

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${fileName}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[Certificate PDF API] Error:", err);
    return NextResponse.json(
      { success: false, message: "Failed to generate certificate PDF" },
      { status: 500 }
    );
  }
}
