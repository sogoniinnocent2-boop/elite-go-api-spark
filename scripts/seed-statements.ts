import { generateStatement, getWeeklyPeriod, getMonthlyPeriod, emailStatementToDriver } from "../src/services/statementService";
import { db } from "../src/config/firebase";
import crypto from "crypto";
import fs from "fs";

async function main() {
  const driverUid = "phys-driver-" + crypto.randomBytes(3).toString("hex");
  await db.collection("users").doc(driverUid).set({
    uid: driverUid, fullName: "Physical Test Driver", email: "phys.driver@test.elitego",
    phone: "+27821234567", role: "DRIVER", verificationStatus: "APPROVED", createdAt: Date.now(),
  });
  const thur = new Date("2026-11-05T10:00:00Z").getTime();
  const week = getWeeklyPeriod(thur);
  const month = getMonthlyPeriod(thur);
  const weekly = await generateStatement(driverUid, "WEEKLY", week.start, week.end, "Physical Test Driver", "phys.driver@test.elitego");
  const monthly = await generateStatement(driverUid, "MONTHLY", month.start, month.end, "Physical Test Driver", null);
  const emailResult = await emailStatementToDriver(weekly, "phys.driver@test.elitego", "Physical Test Driver");
  const weeklyBuf = Buffer.from(weekly.pdfBase64!, "base64");
  const monthlyBuf = Buffer.from(monthly.pdfBase64!, "base64");
  fs.writeFileSync("weekly-sample.pdf", weeklyBuf);
  fs.writeFileSync("monthly-sample.pdf", monthlyBuf);
  const out = {
    driverUid,
    weeklyId: weekly.statementId,
    weeklyNumber: weekly.statementNumber,
    weeklyPdfBytes: weeklyBuf.length,
    weeklyPdfHeader: weeklyBuf.subarray(0, 5).toString("latin1"),
    monthlyId: monthly.statementId,
    monthlyNumber: monthly.statementNumber,
    monthlyPdfBytes: monthlyBuf.length,
    monthlyPdfHeader: monthlyBuf.subarray(0, 5).toString("latin1"),
    emailStatus: emailResult.emailStatus,
    emailEvidence: emailResult.evidence,
  };
  fs.writeFileSync("seed-result.json", JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
