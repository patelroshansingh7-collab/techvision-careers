import fs from "fs";
import path from "path";
import { jsPDF } from "jspdf";
import QRCode from "qrcode";
import { formatDate } from "./utils";

export interface CertificatePdfInput {
  certNo: string;
  internName: string;
  courseTitle: string;
  startDate: string | Date;
  endDate: string | Date;
  issuedAt?: string | Date;
  mode?: string;
  mentorName?: string;
  mentorTitle?: string;
  directorName?: string;
  directorTitle?: string;
}

const assetCache: Record<string, string | null> = {};

function loadPublicAssetBase64(relativePath: string): string | null {
  if (relativePath in assetCache) {
    return assetCache[relativePath];
  }
  try {
    const fullPath = path.join(process.cwd(), "public", relativePath);
    if (fs.existsSync(fullPath)) {
      const b64 = `data:image/png;base64,${fs.readFileSync(fullPath).toString("base64")}`;
      assetCache[relativePath] = b64;
      return b64;
    }
  } catch (e) {
    console.warn(`[CertificatePDF] Could not read asset ${relativePath}:`, e);
  }
  assetCache[relativePath] = null;
  return null;
}

export function buildVerificationUrl(data: CertificatePdfInput): string {
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://techvision-careers.vercel.app").replace(/\/$/, "");
  const cleanId = (data.certNo || "TVC-IN-2026-0142").trim();
  const params = new URLSearchParams();
  if (data.internName) params.set("n", data.internName);
  if (data.courseTitle) params.set("c", data.courseTitle);

  const toDateParam = (val?: string | Date) => {
    if (!val) return "";
    try {
      const d = typeof val === "string" ? val : val.toISOString();
      return d.split("T")[0];
    } catch {
      return "";
    }
  };

  const sDate = toDateParam(data.startDate);
  const eDate = toDateParam(data.endDate);
  const iDate = toDateParam(data.issuedAt);
  if (sDate) params.set("s", sDate);
  if (eDate) params.set("e", eDate);
  if (iDate) params.set("i", iDate);
  if (data.mode) params.set("m", data.mode);

  const queryStr = params.toString();
  return `${appUrl}/verify/${encodeURIComponent(cleanId)}${queryStr ? `?${queryStr}` : ""}`;
}

export async function generateCertificatePdfBuffer(
  data: CertificatePdfInput
): Promise<{ buffer: Buffer; fileName: string; verifyUrl: string }> {
  const W = 1122;
  const H = 793;

  const doc = new jsPDF({
    orientation: "landscape",
    unit: "px",
    format: [W, H],
    compress: true,
    hotfixes: ["px_scaling"],
  });

  const certId = (data.certNo || "TVC-IN-2026-0142").trim();
  const internName = (data.internName || "Candidate").trim();
  const courseTitle = (data.courseTitle || "Engineering Internship Program").trim();
  const formattedStart = formatDate(data.startDate);
  const formattedEnd = formatDate(data.endDate);
  const formattedIssue = formatDate(data.issuedAt || new Date());
  const modeLabel = data.mode || "Online";
  const verifyUrl = buildVerificationUrl(data);

  // Colors matching CertificateView (#0E1B47 Navy, #C9A14A Gold)
  const NAVY: [number, number, number] = [14, 27, 71];
  const GOLD: [number, number, number] = [201, 161, 74];
  const GOLD_LIGHT: [number, number, number] = [232, 201, 122];
  const SLATE_DARK: [number, number, number] = [51, 65, 85];
  const SLATE_MID: [number, number, number] = [71, 85, 105];
  const SLATE_MUTED: [number, number, number] = [100, 116, 139];
  const GREEN: [number, number, number] = [22, 163, 74];

  // 1. Crisp White Paper Background
  doc.setFillColor(255, 255, 255);
  doc.rect(0, 0, W, H, "F");

  // 2. Corner Triangles (Top-Left)
  doc.setFillColor(...GOLD);
  doc.triangle(0, 0, 162, 0, 0, 162, "F");
  doc.setFillColor(...NAVY);
  doc.triangle(0, 0, 152, 0, 0, 152, "F");

  // Top-Right Tag Corner
  doc.setFillColor(...GOLD);
  doc.triangle(W - 285, 0, W, 0, W, 56, "F");
  doc.setFillColor(...NAVY);
  doc.triangle(W - 275, 0, W, 0, W, 48, "F");

  // Bottom-Left Corner Ribbons
  doc.setFillColor(...GOLD);
  doc.triangle(0, H - 100, 0, H, 100, H, "F");
  doc.setFillColor(...NAVY);
  doc.triangle(0, H - 86, 0, H, 86, H, "F");

  // Bottom-Right Corner Ribbons
  doc.setFillColor(...GOLD);
  doc.triangle(W, H - 100, W, H, W - 100, H, "F");
  doc.setFillColor(...NAVY);
  doc.triangle(W, H - 86, W, H, W - 86, H, "F");

  // 3. Inner Gold Frame
  doc.setDrawColor(...GOLD);
  doc.setLineWidth(2);
  doc.rect(18, 18, W - 36, H - 36, "S");

  // Subtle double hairline
  doc.setDrawColor(...GOLD_LIGHT);
  doc.setLineWidth(0.7);
  doc.rect(24, 24, W - 48, H - 48, "S");

  // Top-Left Circular Monogram Badge
  doc.setFillColor(...GOLD);
  doc.circle(46, 46, 30, "F");
  doc.setFillColor(...NAVY);
  doc.circle(46, 46, 26.5, "F");
  doc.setDrawColor(...GOLD_LIGHT);
  doc.setLineWidth(0.8);
  doc.circle(46, 46, 23.5, "S");
  doc.setTextColor(253, 224, 71);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(7);
  doc.text("* * *", 46, 36, { align: "center" });
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(14);
  doc.text("TC", 46, 50, { align: "center" });
  doc.setTextColor(...GOLD_LIGHT);
  doc.setFontSize(5.5);
  doc.text("TECHVISION", 46, 59, { align: "center" });

  // Top-Right Certificate ID Tag
  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.text(`Certificate ID: ${certId}`, W - 24, 22, { align: "right" });

  // 4. Brand Header
  const brandBoxX = 365;
  const brandBoxY = 46;
  doc.setFillColor(...NAVY);
  doc.roundedRect(brandBoxX, brandBoxY, 46, 46, 8, 8, "F");
  doc.setDrawColor(...GOLD);
  doc.setLineWidth(1.2);
  doc.roundedRect(brandBoxX, brandBoxY, 46, 46, 8, 8, "S");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(18);
  doc.setTextColor(255, 255, 255);
  doc.text("T", brandBoxX + 13, brandBoxY + 30);
  doc.setTextColor(...GOLD);
  doc.text("V", brandBoxX + 25, brandBoxY + 30);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(22);
  doc.setTextColor(...NAVY);
  doc.text("TECHVISION", 422, 68);
  doc.setTextColor(...GOLD);
  doc.text("CAREERS", 566, 68);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.5);
  doc.setTextColor(...SLATE_MID);
  doc.text("EMPOWERING CAREERS THROUGH TECHNOLOGY & SKILLS", 422, 84);

  // 5. Title Block
  doc.setFont("times", "bold");
  doc.setFontSize(44);
  doc.setTextColor(...NAVY);
  doc.text("CERTIFICATE", W / 2, 145, { align: "center" });

  doc.setDrawColor(...GOLD);
  doc.setLineWidth(1.5);
  doc.line(W / 2 - 205, 165, W / 2 - 120, 165);
  doc.line(W / 2 + 120, 165, W / 2 + 205, 165);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(11.5);
  doc.setTextColor(...GOLD);
  doc.text("OF INTERNSHIP COMPLETION", W / 2, 169, { align: "center" });

  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.setTextColor(...SLATE_MUTED);
  doc.text("This is to certify that", W / 2, 198, { align: "center" });

  // 6. Student Name & Diamond Divider
  doc.setFont("helvetica", "bold");
  const nameSize = internName.length > 26 ? 28 : 34;
  doc.setFontSize(nameSize);
  doc.setTextColor(...NAVY);
  doc.text(internName, W / 2, 244, { align: "center" });

  doc.setDrawColor(...GOLD);
  doc.setLineWidth(1.2);
  doc.line(W / 2 - 180, 260, W / 2 - 12, 260);
  doc.line(W / 2 + 12, 260, W / 2 + 180, 260);
  doc.setFillColor(...GOLD);
  doc.circle(W / 2, 260, 3.5, "F");

  // 7. 3-Column Body
  // Left Metadata Column (x=54)
  const metaItems = [
    { label: "START DATE", value: formattedStart },
    { label: "END DATE", value: formattedEnd },
    { label: "ISSUE DATE", value: formattedIssue },
    { label: "MODE", value: modeLabel },
    { label: "PROGRAM", value: "Internship" },
  ];

  let metaY = 308;
  for (const m of metaItems) {
    doc.setDrawColor(...GOLD);
    doc.setLineWidth(1.2);
    doc.setFillColor(255, 251, 235);
    doc.circle(68, metaY + 8, 12, "FD");
    doc.setFillColor(...GOLD);
    doc.circle(68, metaY + 8, 3.2, "F");

    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(...SLATE_MUTED);
    doc.text(m.label, 90, metaY + 4);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(10.5);
    doc.setTextColor(...NAVY);
    doc.text(String(m.value), 90, metaY + 18);

    metaY += 46;
  }

  // Center Narrative Column
  const centerX = W / 2;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(13);
  doc.setTextColor(...SLATE_DARK);
  doc.text("has successfully completed the internship program in", centerX, 314, {
    align: "center",
  });

  doc.setFont("times", "bold");
  doc.setFontSize(courseTitle.length > 42 ? 18 : 21);
  doc.setTextColor(...NAVY);
  const courseLines = doc.splitTextToSize(courseTitle, 560);
  doc.text(courseLines, centerX, 344, { align: "center" });

  const afterCourseY = 344 + (courseLines.length - 1) * 22;

  doc.setFont("helvetica", "normal");
  doc.setFontSize(12.5);
  doc.setTextColor(...SLATE_DARK);
  doc.text("at TechVision Careers.", centerX, afterCourseY + 26, { align: "center" });

  doc.setFont("helvetica", "normal");
  doc.setFontSize(11);
  doc.setTextColor(...SLATE_MID);
  const para1 = doc.splitTextToSize(
    "During the internship period, the student demonstrated dedication, professionalism, willingness to learn, and active participation in assigned tasks and projects.",
    560
  );
  doc.text(para1, centerX, afterCourseY + 58, { align: "center", lineHeightFactor: 1.4 });

  const para2 = doc.splitTextToSize(
    `The internship was successfully completed from ${formattedStart} to ${formattedEnd}. We appreciate the student's efforts and contribution during the internship and wish them continued success in their academic and professional career.`,
    560
  );
  doc.text(para2, centerX, afterCourseY + 106, { align: "center", lineHeightFactor: 1.4 });

  // Right Column: VERIFIED Shield + Scannable QR Code
  const rightCenterX = 978;
  doc.setDrawColor(...GOLD);
  doc.setLineWidth(1.5);
  doc.setFillColor(240, 253, 244);
  doc.circle(rightCenterX, 314, 16, "FD");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(13);
  doc.setTextColor(...GREEN);
  doc.text("✓", rightCenterX, 319, { align: "center" });

  doc.setFontSize(10);
  doc.text("VERIFIED", rightCenterX, 343, { align: "center" });

  const qrSize = 104;
  const qrX = rightCenterX - qrSize / 2;
  const qrY = 354;
  doc.setDrawColor(226, 232, 240);
  doc.setFillColor(255, 255, 255);
  doc.roundedRect(qrX - 6, qrY - 6, qrSize + 12, qrSize + 12, 8, 8, "FD");

  const qrDataUrl = await QRCode.toDataURL(verifyUrl, {
    width: 320,
    margin: 1,
    color: { dark: "#000000", light: "#FFFFFF" },
    errorCorrectionLevel: "M",
  });
  doc.addImage(qrDataUrl, "PNG", qrX, qrY, qrSize, qrSize, undefined, "FAST");

  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.setTextColor(...SLATE_MID);
  doc.text("Scan to Verify", rightCenterX, qrY + qrSize + 22, { align: "center" });
  doc.text("Certificate", rightCenterX, qrY + qrSize + 34, { align: "center" });

  // 8. Footer: Signatories & Official AICTE/ICAC Seal
  const footerBaseY = 690;

  // Left Signatory: Rahul Sharma
  const rahulSig = loadPublicAssetBase64("assets/signatures/rahul_signature.png");
  if (rahulSig) {
    doc.addImage(rahulSig, "PNG", 96, footerBaseY - 46, 128, 36, undefined, "FAST");
  }
  doc.setDrawColor(...GOLD);
  doc.setLineWidth(1.5);
  doc.line(70, footerBaseY - 4, 250, footerBaseY - 4);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.setTextColor(...NAVY);
  doc.text(data.mentorName || "Rahul Sharma", 160, footerBaseY + 14, { align: "center" });
  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  doc.setTextColor(...SLATE_MUTED);
  doc.text(data.mentorTitle || "Program Director", 160, footerBaseY + 29, { align: "center" });
  doc.setFontSize(8);
  doc.text("AUTHORIZED SIGNATORY", 160, footerBaseY + 42, { align: "center" });

  // Center Official Seal: AICTE & ICAC
  const sealImg = loadPublicAssetBase64("assets/badges/aicte_icac_approved.png");
  if (sealImg) {
    doc.addImage(sealImg, "PNG", W / 2 - 38, footerBaseY - 76, 76, 106, undefined, "FAST");
  }

  // Right Signatory: Anjali Mehta
  const anjaliSig = loadPublicAssetBase64("assets/signatures/anjali_signature.png");
  if (anjaliSig) {
    doc.addImage(anjaliSig, "PNG", W - 184, footerBaseY - 50, 48, 42, undefined, "FAST");
  }
  doc.setDrawColor(...GOLD);
  doc.setLineWidth(1.5);
  doc.line(W - 250, footerBaseY - 4, W - 70, footerBaseY - 4);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.setTextColor(...NAVY);
  doc.text(data.directorName || "Anjali Mehta", W - 160, footerBaseY + 14, { align: "center" });
  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  doc.setTextColor(...SLATE_MUTED);
  doc.text(data.directorTitle || "Head of Operations", W - 160, footerBaseY + 29, { align: "center" });
  doc.setFontSize(8);
  doc.text("AUTHORIZED SIGNATORY", W - 160, footerBaseY + 42, { align: "center" });

  // Bottom Portal URL
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9.5);
  doc.setTextColor(...NAVY);
  doc.text("www.techvisioncareers.com", W / 2, H - 28, { align: "center" });

  const buffer = Buffer.from(doc.output("arraybuffer"));
  const safeName = internName.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "") || "Student";
  const fileName = `Certificate_${safeName}_${certId}.pdf`;

  return { buffer, fileName, verifyUrl };
}
