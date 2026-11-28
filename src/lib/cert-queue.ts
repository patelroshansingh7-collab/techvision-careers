import { waitUntil } from "@vercel/functions";
import { prisma } from "./prisma";
import { memoryStore, StoredEnrollment } from "./store";
import { generateCertNo } from "./cert-id";
import { generateCertificatePdfBuffer } from "./certificate-pdf";
import { sendCertificateIssuedNotifications } from "./email";

const HOP_CHUNK_MS = 45_000;
const LOCK_STALE_MS = 45_000;
const RETRY_DELAY_SECONDS = [20, 35, 50]; // Up to 3 automatic retries

const globalQueueState = globalThis as unknown as {
  tv_cert_job_locks?: Set<string>;
  tv_cert_timers?: Map<string, NodeJS.Timeout>;
};

function getLocks(): Set<string> {
  if (!globalQueueState.tv_cert_job_locks) {
    globalQueueState.tv_cert_job_locks = new Set<string>();
  }
  return globalQueueState.tv_cert_job_locks;
}

function getTimers(): Map<string, NodeJS.Timeout> {
  if (!globalQueueState.tv_cert_timers) {
    globalQueueState.tv_cert_timers = new Map<string, NodeJS.Timeout>();
  }
  return globalQueueState.tv_cert_timers;
}

export function getJobSecret(): string {
  return (
    process.env.CRON_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    "techvision_cert_worker_secret_2026"
  ).trim();
}

export function getDeliveryDelaySeconds(): number {
  const parsed = parseInt(process.env.AUTO_CERT_DELAY_SECONDS || "120", 10);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 300) {
    return parsed;
  }
  return 120; // Default 2 minutes (within 2-5 minute SLA)
}

export function getAppBaseUrl(explicitOrigin?: string): string {
  if (explicitOrigin && explicitOrigin.startsWith("http")) {
    return explicitOrigin.replace(/\/$/, "");
  }
  if (process.env.NEXT_PUBLIC_APP_URL) {
    return process.env.NEXT_PUBLIC_APP_URL.replace(/\/$/, "");
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return "https://techvision-careers.vercel.app";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * Create persistent job record in Prisma DB (if DB available) and memoryStore.
 */
export async function enqueueCertificateJob({
  orderId,
  enrollmentId,
  studentEmail,
  scheduledAt,
}: {
  orderId: string;
  enrollmentId: string;
  studentEmail: string;
  scheduledAt: Date;
}): Promise<void> {
  try {
    await prisma.certificateJob.upsert({
      where: { orderId },
      update: { scheduledAt },
      create: {
        orderId,
        enrollmentId,
        studentEmail: studentEmail.toLowerCase().trim(),
        status: "PROCESSING",
        retryCount: 0,
        maxRetries: 3,
        scheduledAt,
      },
    });
  } catch (err) {
    console.warn("[CertQueue] Prisma CertificateJob upsert bypassed:", err);
  }
}

/**
 * Dispatch background delayed execution using QStash (if configured),
 * Vercel waitUntil hop chain (on Vercel), or native Node timer (local/VPS).
 */
export async function scheduleBackgroundDelivery(
  orderId: string,
  delayMs: number,
  originUrl?: string
): Promise<void> {
  const baseUrl = getAppBaseUrl(originUrl);
  const workerUrl = `${baseUrl}/api/jobs/process-certificate-queue`;
  const delaySeconds = Math.max(1, Math.ceil(delayMs / 1000));

  // 1. Optional Upstash QStash durable HTTP queue
  const qstashToken = process.env.QSTASH_TOKEN?.trim();
  if (qstashToken) {
    try {
      const qstashUrl = `https://qstash.upstash.io/v2/publish/${encodeURIComponent(workerUrl)}`;
      const res = await fetch(qstashUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${qstashToken}`,
          "Content-Type": "application/json",
          "Upstash-Delay": `${delaySeconds}s`,
          "Upstash-Retries": "3",
          "Upstash-Forward-x-job-secret": getJobSecret(),
        },
        body: JSON.stringify({ orderId }),
      });
      if (res.ok) {
        console.log(`[CertQueue] QStash job scheduled for ${orderId} in ${delaySeconds}s`);
        return;
      }
      console.warn(`[CertQueue] QStash publish returned ${res.status}, falling back to hop worker`);
    } catch (e) {
      console.warn("[CertQueue] QStash publish error, falling back to hop worker:", e);
    }
  }

  // 2. Vercel Serverless: use waitUntil + 45s safe hop chain (never freezes on response return)
  if (process.env.VERCEL) {
    waitUntil(executeDelayHop(orderId, delayMs, baseUrl));
    return;
  }

  // 3. Long-running Node.js server / local dev: native timer
  const timers = getTimers();
  const existingTimer = timers.get(orderId);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }
  const timer = setTimeout(() => {
    timers.delete(orderId);
    processCertificateJob(orderId).catch((err) =>
      console.error(`[CertQueue] Timer worker error for ${orderId}:`, err)
    );
  }, Math.max(50, delayMs));
  timers.set(orderId, timer);
  console.log(`[CertQueue] Local Node timer scheduled for ${orderId} in ${delaySeconds}s`);
}

/**
 * Runs inside Vercel waitUntil with max 45s chunks per invocation, then chains /api/jobs/delay-hop
 * so delayed execution (2-5 mins) finishes cleanly within Vercel's 60s function cap.
 */
export async function executeDelayHop(
  orderId: string,
  remainingMs: number,
  baseUrl: string
): Promise<void> {
  try {
    if (remainingMs <= HOP_CHUNK_MS) {
      if (remainingMs > 0) {
        await sleep(remainingMs);
      }
      await processCertificateJob(orderId);
      return;
    }

    await sleep(HOP_CHUNK_MS);
    const nextRemaining = Math.max(0, remainingMs - HOP_CHUNK_MS);
    const hopEndpoint = `${baseUrl}/api/jobs/delay-hop`;

    const res = await fetch(hopEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-job-secret": getJobSecret(),
      },
      body: JSON.stringify({
        orderId,
        remainingMs: nextRemaining,
        baseUrl,
      }),
    });

    if (!res.ok) {
      console.warn(`[CertQueue] Hop endpoint returned ${res.status}, attempting direct process fallback`);
      await processCertificateJob(orderId, { forceImmediate: true });
    }
  } catch (err) {
    console.error(`[CertQueue] Hop execution error for ${orderId}:`, err);
  }
}

/**
 * Core Idempotent Job Processor:
 * 1. Prevents duplicate certificates and duplicate emails via DB locks + memory mutex + sent checks.
 * 2. Generates Certificate ID + stores in Prisma DB + memoryStore + cloud bins ("Certificate Generated").
 * 3. Renders personalized PDF certificate with QR verification code.
 * 4. Sends email with PDF attachment.
 * 5. Retries up to 3 times on failure; sets "Email Sent" or "Email Delivery Failed".
 */
export async function processCertificateJob(
  orderId: string,
  options: { forceImmediate?: boolean } = {}
): Promise<{
  success: boolean;
  status: string;
  orderId: string;
  certNo?: string;
  retryCount?: number;
  skipped?: boolean;
  error?: string;
}> {
  if (!orderId) {
    return { success: false, status: "INVALID", orderId: "", error: "Missing orderId" };
  }

  const locks = getLocks();
  if (locks.has(orderId)) {
    return { success: true, status: "LOCKED", orderId, skipped: true };
  }
  locks.add(orderId);

  try {
    // Ensure memoryStore has freshest cloud state across serverless lambdas
    await memoryStore.syncFromCloud(true).catch(() => {});

    let dbEnrollment: any = null;
    try {
      dbEnrollment = await prisma.enrollment.findUnique({
        where: { orderId },
        include: { user: true, course: true, certificate: true, certificateJob: true },
      });
    } catch (e) {
      console.warn("[CertQueue] Prisma enrollment lookup bypassed:", e);
    }

    let memEnr: StoredEnrollment | undefined = memoryStore.getEnrollmentByOrderId(orderId);

    // Reconcile DB enrollment into memoryStore if missing
    if (!memEnr && dbEnrollment) {
      memEnr = memoryStore.registerExternalOrder({
        orderId: dbEnrollment.orderId,
        userName: dbEnrollment.userName,
        userEmail: dbEnrollment.user?.email || "candidate@gmail.com",
        courseTitle: dbEnrollment.course?.title,
        courseSlug: dbEnrollment.course?.slug,
        college: dbEnrollment.college,
        amountINR: dbEnrollment.amountINR,
        startDate: dbEnrollment.startDate?.toISOString?.() || new Date().toISOString(),
        paymentStatus: dbEnrollment.paymentStatus as any,
      });
      memEnr.certificateStatus = dbEnrollment.certificateStatus as any;
      memEnr.emailDeliveryStatus = dbEnrollment.emailDeliveryStatus as any;
      memEnr.emailRetryCount = dbEnrollment.emailRetryCount || 0;
      memEnr.scheduledDeliveryAt = dbEnrollment.scheduledDeliveryAt?.toISOString?.() || null;
      memEnr.certificateGeneratedAt = dbEnrollment.certificateGeneratedAt?.toISOString?.() || null;
      memEnr.emailSentAt = dbEnrollment.emailSentAt?.toISOString?.() || null;
      if (dbEnrollment.certificate) {
        memEnr.certificate = {
          id: dbEnrollment.certificate.id,
          certNo: dbEnrollment.certificate.certNo,
          enrollmentId: dbEnrollment.id,
          pdfUrl: dbEnrollment.certificate.pdfUrl,
          qrPayload: dbEnrollment.certificate.qrPayload,
          issuedAt: dbEnrollment.certificate.issuedAt.toISOString(),
          revoked: dbEnrollment.certificate.revoked,
        };
      }
    }

    if (!memEnr && !dbEnrollment) {
      return { success: false, status: "NOT_FOUND", orderId, error: "Order not found" };
    }

    // STRICT ADMIN VERIFICATION GATE:
    // Never generate or email a certificate unless Admin has verified/approved the registration
    const memPayStatus = (memEnr?.paymentStatus || "").toUpperCase();
    const dbPayStatus = (dbEnrollment?.paymentStatus || "").toUpperCase();
    const isAdminVerified =
      memPayStatus === "PAID" ||
      memPayStatus === "MANUAL_APPROVED" ||
      dbPayStatus === "PAID" ||
      dbPayStatus === "MANUAL_APPROVED";

    if (!isAdminVerified) {
      return {
        success: false,
        status: "AWAITING_ADMIN_VERIFICATION",
        orderId,
        skipped: true,
        error: "Admin verification is required before generating or emailing certificate.",
      };
    }

    // Check duplicate email guard BEFORE doing any work
    const alreadySent =
      dbEnrollment?.emailDeliveryStatus === "SENT" ||
      dbEnrollment?.certificateStatus === "EMAIL_SENT" ||
      Boolean(dbEnrollment?.emailSentAt) ||
      memEnr?.emailDeliveryStatus === "SENT" ||
      memEnr?.certificateStatus === "EMAIL_SENT" ||
      Boolean(memEnr?.emailSentAt);

    if (alreadySent) {
      return {
        success: true,
        status: "EMAIL_SENT",
        orderId,
        certNo: dbEnrollment?.certificate?.certNo || memEnr?.certificate?.certNo,
        skipped: true,
      };
    }

    // Check retry limit guard
    const currentRetryCount = Math.max(
      dbEnrollment?.emailRetryCount || 0,
      dbEnrollment?.certificateJob?.retryCount || 0,
      memEnr?.emailRetryCount || 0
    );
    const maxRetries = dbEnrollment?.maxEmailRetries || memEnr?.maxEmailRetries || 3;

    if (
      (dbEnrollment?.certificateStatus === "EMAIL_DELIVERY_FAILED" ||
        memEnr?.certificateStatus === "EMAIL_DELIVERY_FAILED") &&
      currentRetryCount >= maxRetries
    ) {
      return {
        success: false,
        status: "EMAIL_DELIVERY_FAILED",
        orderId,
        certNo: dbEnrollment?.certificate?.certNo || memEnr?.certificate?.certNo,
        retryCount: currentRetryCount,
        skipped: true,
      };
    }

    // Check scheduled time window unless forced
    const scheduledIso =
      dbEnrollment?.certificateJob?.scheduledAt ||
      dbEnrollment?.scheduledDeliveryAt ||
      memEnr?.scheduledDeliveryAt;
    if (!options.forceImmediate && scheduledIso) {
      const targetMs = new Date(scheduledIso).getTime();
      if (Number.isFinite(targetMs) && Date.now() + 2000 < targetMs) {
        return {
          success: true,
          status: "PROCESSING",
          orderId,
          skipped: true,
        };
      }
    }

    // Acquire DB job lock if available (prevents cross-lambda concurrent duplicate sends)
    if (dbEnrollment?.certificateJob) {
      const lockedAt = dbEnrollment.certificateJob.lockedAt
        ? new Date(dbEnrollment.certificateJob.lockedAt).getTime()
        : 0;
      if (lockedAt && Date.now() - lockedAt < LOCK_STALE_MS) {
        return { success: true, status: "LOCKED", orderId, skipped: true };
      }
      try {
        await prisma.certificateJob.update({
          where: { orderId },
          data: { lockedAt: new Date() },
        });
      } catch (e) {}
    }

    // STEP A: Generate Certificate (Idempotent — reuse if already generated)
    let certNo = dbEnrollment?.certificate?.certNo || memEnr?.certificate?.certNo || "";
    const nowDate = new Date();
    const nowIso = nowDate.toISOString();

    if (!certNo) {
      certNo = generateCertNo();
      let attempts = 0;
      while (memoryStore.getEnrollmentByCertNo(certNo) && attempts < 15) {
        certNo = generateCertNo();
        attempts++;
      }
    }

    // Persist certificate in Prisma DB if DB enrollment exists and lacks Certificate row
    if (dbEnrollment && !dbEnrollment.certificate) {
      try {
        const appUrl = getAppBaseUrl();
        await prisma.certificate.upsert({
          where: { enrollmentId: dbEnrollment.id },
          update: {},
          create: {
            certNo,
            enrollmentId: dbEnrollment.id,
            pdfUrl: `/api/certificates/${certNo}/pdf`,
            qrPayload: `${appUrl}/verify/${certNo}`,
            issuedAt: nowDate,
          },
        });
      } catch (e) {
        console.warn("[CertQueue] Prisma Certificate upsert warning:", e);
      }
    }

    // Persist certificate in Memory Store + Cloud Ledger
    if (memEnr) {
      memEnr = memoryStore.issueCertificateOnly(orderId, certNo) || memEnr;
      memoryStore.updateDeliveryStatus(orderId, {
        certificateStatus: "CERTIFICATE_GENERATED",
        certificateGeneratedAt: memEnr.certificateGeneratedAt || nowIso,
        emailDeliveryStatus: "SENDING",
      });
      await memoryStore.patchEnrollmentToCloud(memEnr).catch(() => {});
    }

    // Update Prisma Enrollment + Job to "CERTIFICATE_GENERATED" before sending email
    if (dbEnrollment) {
      try {
        await prisma.enrollment.update({
          where: { orderId },
          data: {
            certificateStatus: "CERTIFICATE_GENERATED",
            certificateGeneratedAt: dbEnrollment.certificateGeneratedAt || nowDate,
            emailDeliveryStatus: "SENDING",
          },
        });
        await prisma.certificateJob.updateMany({
          where: { orderId },
          data: {
            certNo,
            status: "CERTIFICATE_GENERATED",
            certificateIssuedAt: dbEnrollment.certificateGeneratedAt || nowDate,
          },
        });
      } catch (e) {}
    }

    // Resolve final student & course fields
    const studentName = dbEnrollment?.userName || memEnr?.userName || "Student";
    const studentEmail = dbEnrollment?.user?.email || memEnr?.userEmail || "";
    const courseTitle = dbEnrollment?.course?.title || memEnr?.course?.title || "Engineering Internship";
    const startDate = dbEnrollment?.startDate || memEnr?.startDate || nowIso;
    const endDate = dbEnrollment?.endDate || memEnr?.endDate || nowIso;
    const issuedAt = dbEnrollment?.certificate?.issuedAt || memEnr?.certificate?.issuedAt || nowIso;
    const mode = dbEnrollment?.mode || memEnr?.mode || "Online";

    // STEP B: Generate Personalized PDF Certificate
    const { buffer: pdfBuffer, fileName: pdfFileName } = await generateCertificatePdfBuffer({
      certNo,
      internName: studentName,
      courseTitle,
      startDate,
      endDate,
      issuedAt,
      mode,
    });

    // STEP C: Send Email with PDF Attachment
    const emailResult = await sendCertificateIssuedNotifications({
      userName: studentName,
      userEmail: studentEmail,
      courseTitle,
      orderId,
      certNo,
      startDate,
      endDate,
      issuedAt,
      mode,
      pdfBuffer,
      pdfFileName,
      notifyAdmin: false,
    });

    if (emailResult.success) {
      const sentAt = new Date();
      if (memEnr) {
        memoryStore.updateDeliveryStatus(orderId, {
          certificateStatus: "EMAIL_SENT",
          emailDeliveryStatus: "SENT",
          emailSentAt: sentAt.toISOString(),
          emailMessageId: emailResult.messageId || null,
          lastEmailError: null,
        });
        await memoryStore.patchEnrollmentToCloud(memEnr).catch(() => {});
        await memoryStore.syncToCloud().catch(() => {});
      }

      if (dbEnrollment) {
        try {
          await prisma.enrollment.update({
            where: { orderId },
            data: {
              certificateStatus: "EMAIL_SENT",
              emailDeliveryStatus: "SENT",
              emailSentAt: sentAt,
              emailMessageId: emailResult.messageId || null,
              lastEmailError: null,
            },
          });
          await prisma.certificateJob.updateMany({
            where: { orderId },
            data: {
              status: "EMAIL_SENT",
              emailSentAt: sentAt,
              emailMessageId: emailResult.messageId || null,
              lastError: null,
              lockedAt: null,
            },
          });
        } catch (e) {}
      }

      console.log(`[CertQueue] Delivered certificate #${certNo} PDF email to ${studentEmail}`);
      return {
        success: true,
        status: "EMAIL_SENT",
        orderId,
        certNo,
        retryCount: currentRetryCount,
      };
    }

    // STEP D: Failure -> Automatic Retry Logic (up to 3 retries)
    const errMessage = emailResult.error || "Unknown email delivery failure";
    const exhausted = currentRetryCount >= maxRetries;
    const nextRetryCount = exhausted ? maxRetries : currentRetryCount + 1;
    const nextStatus = exhausted ? "EMAIL_DELIVERY_FAILED" : "CERTIFICATE_GENERATED";
    const nextEmailState = exhausted ? "FAILED" : "QUEUED";
    const retryDelaySec = RETRY_DELAY_SECONDS[Math.min(Math.max(nextRetryCount - 1, 0), RETRY_DELAY_SECONDS.length - 1)] || 30;
    const nextRetryDate = new Date(Date.now() + retryDelaySec * 1000);

    if (memEnr) {
      memoryStore.updateDeliveryStatus(orderId, {
        certificateStatus: nextStatus,
        emailDeliveryStatus: nextEmailState,
        emailRetryCount: nextRetryCount,
        lastEmailError: errMessage,
      });
      await memoryStore.patchEnrollmentToCloud(memEnr).catch(() => {});
      await memoryStore.syncToCloud().catch(() => {});
    }

    if (dbEnrollment) {
      try {
        await prisma.enrollment.update({
          where: { orderId },
          data: {
            certificateStatus: nextStatus,
            emailDeliveryStatus: nextEmailState,
            emailRetryCount: nextRetryCount,
            lastEmailError: errMessage,
          },
        });
        await prisma.certificateJob.updateMany({
          where: { orderId },
          data: {
            status: nextStatus,
            retryCount: nextRetryCount,
            lastError: errMessage,
            nextRetryAt: exhausted ? null : nextRetryDate,
            lockedAt: null,
          },
        });
      } catch (e) {}
    }

    if (!exhausted) {
      console.warn(
        `[CertQueue] Email delivery failed for ${orderId} (${errMessage}). Scheduling automatic retry ${nextRetryCount}/${maxRetries} in ${retryDelaySec}s...`
      );
      await scheduleBackgroundDelivery(orderId, retryDelaySec * 1000).catch(() => {});
    } else {
      console.error(
        `[CertQueue] Email delivery FAILED permanently after ${maxRetries} retries for ${orderId}: ${errMessage}`
      );
    }

    return {
      success: false,
      status: nextStatus,
      orderId,
      certNo,
      retryCount: nextRetryCount,
      error: errMessage,
    };
  } finally {
    locks.delete(orderId);
  }
}

/**
 * Sweeps all pending or retry-due certificate jobs (used by cron worker & dashboard safety sweep).
 */
export async function processDueCertificateJobs(filterEmailOrQuery?: string): Promise<number> {
  let processed = 0;
  const now = Date.now();
  const candidates = new Set<string>();

  // 1. Check Prisma CertificateJob queue
  try {
    const jobs = await prisma.certificateJob.findMany({
      where: {
        status: { in: ["PROCESSING", "CERTIFICATE_GENERATED"] },
        scheduledAt: { lte: new Date(now) },
        enrollment: {
          paymentStatus: { in: ["PAID", "MANUAL_APPROVED"] },
        },
        ...(filterEmailOrQuery
          ? {
              OR: [
                { studentEmail: { equals: filterEmailOrQuery.toLowerCase().trim() } },
                { orderId: { equals: filterEmailOrQuery.trim() } },
              ],
            }
          : {}),
      },
      take: 25,
    });
    for (const job of jobs) {
      if (job.nextRetryAt && new Date(job.nextRetryAt).getTime() > now) continue;
      if (job.emailSentAt) continue;
      if (job.retryCount > job.maxRetries) continue;
      candidates.add(job.orderId);
    }
  } catch (e) {}

  // 2. Check Memory Store / Cloud Bins (Only Admin-verified PAID enrollments)
  try {
    await memoryStore.syncFromCloud().catch(() => {});
    const all = memoryStore.getAllEnrollments();
    const cleanFilter = (filterEmailOrQuery || "").toLowerCase().trim();
    for (const enr of all) {
      const pStatus = (enr.paymentStatus || "").toUpperCase();
      if (pStatus !== "PAID" && pStatus !== "MANUAL_APPROVED") {
        continue;
      }

      if (cleanFilter) {
        const match =
          enr.userEmail?.toLowerCase() === cleanFilter ||
          enr.orderId?.toLowerCase() === cleanFilter ||
          enr.certificate?.certNo?.toLowerCase() === cleanFilter;
        if (!match) continue;
      }

      if (enr.emailDeliveryStatus === "SENT" || enr.certificateStatus === "EMAIL_SENT" || enr.emailSentAt) {
        continue;
      }
      if (enr.certificateStatus === "EMAIL_DELIVERY_FAILED") continue;
      if ((enr.emailRetryCount || 0) > (enr.maxEmailRetries || 3)) continue;

      if (
        (enr.certificateStatus === "PROCESSING" || enr.certificateStatus === "CERTIFICATE_GENERATED") &&
        enr.scheduledDeliveryAt
      ) {
        const dueMs = new Date(enr.scheduledDeliveryAt).getTime();
        if (Number.isFinite(dueMs) && dueMs <= now) {
          candidates.add(enr.orderId);
        }
      }
    }
  } catch (e) {}

  for (const orderId of candidates) {
    try {
      await processCertificateJob(orderId);
      processed++;
    } catch (e) {
      console.error(`[CertQueue] Sweeper error for ${orderId}:`, e);
    }
  }

  return processed;
}
