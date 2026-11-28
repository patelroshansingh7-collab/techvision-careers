import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { memoryStore } from "@/lib/store";
import { processDueCertificateJobs } from "@/lib/cert-queue";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function resolveCertificateStatus(order: any): string {
  const pStatus = (order.paymentStatus || "").toUpperCase();
  const isVerified = pStatus === "PAID" || pStatus === "MANUAL_APPROVED" || Boolean(order.certificate);
  if (!isVerified) return "PROCESSING";
  if (order.certificateStatus) return order.certificateStatus;
  if (order.emailSentAt || order.emailDeliveryStatus === "SENT") return "EMAIL_SENT";
  if (order.certificate) return "CERTIFICATE_GENERATED";
  return "PROCESSING";
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const query = (
      searchParams.get("query") ||
      searchParams.get("email") ||
      searchParams.get("certNo") ||
      searchParams.get("orderId") ||
      ""
    ).trim().toLowerCase();

    // STRICT PRIVACY: If no search query is provided, NEVER return all orders!
    if (!query) {
      return NextResponse.json({
        success: true,
        enrollments: [],
        message: "Please provide a registered email or certificate ID.",
      });
    }

    // Ensure this lambda has the latest enrollments and sweep any due certificate jobs for this query
    await memoryStore.syncFromCloud().catch(() => {});
    await processDueCertificateJobs(query).catch(() => {});

    const memOrders = memoryStore.getAllEnrollments();
    let dbOrders: any[] = [];

    try {
      dbOrders = await prisma.enrollment.findMany({
        where: {
          OR: [
            { user: { email: { equals: query } } },
            { orderId: { equals: query } },
            { certificate: { certNo: { equals: query } } },
          ],
        },
        include: {
          course: true,
          user: true,
          certificate: true,
          certificateJob: true,
        },
        take: 20,
      });
    } catch (e) {
      console.warn("Prisma student search bypassed:", e);
    }

    // Filter memory store safely
    const matchedMem = memOrders.filter((order) => {
      const emailMatch = (order.userEmail || "").toLowerCase() === query;
      const orderMatch = (order.orderId || "").toLowerCase() === query;
      const certMatch = (order.certificate?.certNo || "").toLowerCase() === query;
      return emailMatch || orderMatch || certMatch;
    });

    const orderMap = new Map<string, any>();
    for (const order of matchedMem) {
      orderMap.set(order.orderId, {
        id: order.id,
        orderId: order.orderId,
        userName: order.userName,
        startDate: order.startDate,
        endDate: order.endDate,
        paymentStatus: order.paymentStatus,
        certificateStatus: resolveCertificateStatus(order),
        emailDeliveryStatus: order.emailDeliveryStatus || (order.certificate ? "SENT" : "PENDING"),
        emailRetryCount: order.emailRetryCount || 0,
        lastEmailError: order.lastEmailError || null,
        scheduledDeliveryAt: order.scheduledDeliveryAt || null,
        certificateGeneratedAt: order.certificateGeneratedAt || order.certificate?.issuedAt || null,
        emailSentAt: order.emailSentAt || null,
        course: {
          title: order.course?.title,
          category: order.course?.category,
          slug: order.course?.slug,
        },
        certificate: order.certificate
          ? {
              certNo: order.certificate.certNo,
              pdfUrl: order.certificate.pdfUrl,
              revoked: order.certificate.revoked,
            }
          : null,
      });
    }

    for (const order of dbOrders) {
      const existingMem = orderMap.get(order.orderId);
      const effectiveStatus =
        order.certificateStatus ||
        existingMem?.certificateStatus ||
        resolveCertificateStatus(order);

      orderMap.set(order.orderId, {
        id: order.id,
        orderId: order.orderId,
        userName: order.userName,
        startDate: order.startDate,
        endDate: order.endDate,
        paymentStatus: order.paymentStatus,
        certificateStatus: effectiveStatus,
        emailDeliveryStatus:
          order.emailDeliveryStatus ||
          existingMem?.emailDeliveryStatus ||
          (order.certificate ? "SENT" : "PENDING"),
        emailRetryCount: Math.max(order.emailRetryCount || 0, existingMem?.emailRetryCount || 0),
        lastEmailError: order.lastEmailError || existingMem?.lastEmailError || null,
        scheduledDeliveryAt:
          order.scheduledDeliveryAt || existingMem?.scheduledDeliveryAt || null,
        certificateGeneratedAt:
          order.certificateGeneratedAt ||
          order.certificate?.issuedAt ||
          existingMem?.certificateGeneratedAt ||
          null,
        emailSentAt: order.emailSentAt || existingMem?.emailSentAt || null,
        course: {
          title: order.course?.title,
          category: order.course?.category,
          slug: order.course?.slug,
        },
        certificate: order.certificate
          ? {
              certNo: order.certificate.certNo,
              pdfUrl: order.certificate.pdfUrl,
              revoked: order.certificate.revoked,
            }
          : existingMem?.certificate || null,
      });
    }

    const enrollments = Array.from(orderMap.values());
    return NextResponse.json({
      success: true,
      enrollments,
      count: enrollments.length,
    });
  } catch (error) {
    console.error("Student orders search error:", error);
    return NextResponse.json(
      { success: false, message: "Search query failed" },
      { status: 500 }
    );
  }
}
