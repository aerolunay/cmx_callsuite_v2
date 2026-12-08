"use strict";

const fs = require("fs");
const path = require("path");
const express = require("express");
const multer = require("multer");
const ExcelJS = require("exceljs");
const { parse: parseCsvSync } = require("csv-parse/sync");
const { stringify: stringifyCsvSync } = require("csv-stringify/sync");
const db = require("../config/db");
const leadCleanupService = require("../services/leadCleanupService");
const { findClosedOutPhoneNumbers, findOtherCampaignHistory, findStillActivePhoneNumbers } = require("../services/leadEligibility");
const leadDialingService = require("../services/leadDialingService");
const dialerService = require("../services/dialerService");

const router = express.Router();

/*
==================================================
LEAD UPLOAD / DNC MANAGEMENT / AUTODIAL RULES — Phase 1
==================================================
Phase 1 of the Outbound Auto-Dial feature: lead upload (CSV/XLSX +
generated template), campaign assignment (outbound campaigns only —
Blended excluded per explicit request, via campaignRoutes.js's own
GET /?type=OUTBOUND filter), DNC list management, and per-campaign
autodial rule storage. This file does NOT contain the actual
auto-dial ENGINE (Phase 2) — nothing here originates a call on its
own; it only stores data and rules for that future engine to read.

Uses the real, confirmed schemas for asterisk.vicidial_lists,
asterisk.vicidial_list, and asterisk.vicidial_dnc (via DESCRIBE, not
assumed) — see the SQL migration's own comment for the two NEW
cmx_dialer tables this introduces (campaign_autodial_rules,
lead_autodial_state).
==================================================
*/

function requireAdmin(req, res, next) {
  if (!req.session || !req.session.authenticated || !req.session.agent) {
    return res.status(401).json({ success: false, message: "Authentication required." });
  }
  if (req.session.agent.accessLevel !== "admin" && req.session.agent.accessLevel !== "wfm") {
    return res.status(403).json({ success: false, message: "Admin access required." });
  }
  return next();
}

const UPLOAD_STAGING_DIR = path.join(__dirname, "..", "tmp", "lead-upload-staging");
fs.mkdirSync(UPLOAD_STAGING_DIR, { recursive: true });

const upload = multer({
  dest: UPLOAD_STAGING_DIR,
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB — generous for a lead/DNC list in CSV or XLSX
});

/*
==================================================
Template generation — shared helper
==================================================
Builds a one-sheet template (headers + one example row) and streams it
back as either .xlsx or .csv.

UPDATED — originally used the `xlsx` (SheetJS) npm package. Swapped out
after a real, confirmed finding: every version of `xlsx` published to
the public npm registry has unpatched HIGH-severity advisories
(GHSA-4r6h-8v6p-xvw6, prototype pollution; GHSA-5pgg-2g8v-p4x9, ReDoS)
— SheetJS's own fixed releases are only distributed via their own CDN,
not npm, so a normal `npm install xlsx` can never actually get a
patched version. Replaced with exceljs (.xlsx) + csv-parse/csv-stringify
(.csv) — actively maintained, narrowly-scoped, no equivalent advisories
at time of writing.
==================================================
*/
async function sendTemplate(res, filenameBase, headers, exampleRow, format) {
  if (format === "csv") {
    const csvText = stringifyCsvSync([headers, exampleRow]);
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="${filenameBase}.csv"`);
    return res.send(csvText);
  }

  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("Template");
  worksheet.addRow(headers);
  worksheet.addRow(exampleRow);
  const buffer = await workbook.xlsx.writeBuffer();

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filenameBase}.xlsx"`);
  return res.send(buffer);
}

/*
==================================================
Parses an uploaded CSV/XLSX file into an array of row objects, keyed
by whatever header row the file actually has (case/whitespace
normalized) — NOT positional.

Format is detected from the ORIGINAL filename's extension (multer's
file.originalname — the client-provided name, not the randomized
staged filename on disk). This is only ever used to pick which parser
to run, never for anything security-sensitive — worst case a
mismatched extension just fails to parse cleanly and surfaces a
friendly error, not a vulnerability.
==================================================
*/
function normalizeRowKeys(row) {
  const normalized = {};
  for (const [key, value] of Object.entries(row)) {
    const normalizedKey = String(key).trim().toLowerCase().replace(/\s+/g, "_");
    normalized[normalizedKey] = typeof value === "string" ? value.trim() : value;
  }
  return normalized;
}

// An exceljs cell value as plain text. REAL BUG FIX, confirmed live
// 2026-11-30: String() on a date cell gave "Tue Apr 01 1969 19:00:00
// GMT-0500 (Eastern Standard Time)", which overflowed last_name (30) and
// failed the whole upload. Dates come back as MM-DD-YYYY (exceljs stores
// them at UTC midnight, so UTC parts are the date as typed); rich text,
// hyperlinks and formulas give their text/result, not "[object Object]".
function cellValueToText(value) {
  if (value === undefined || value === null) return "";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}-${value.getUTCFullYear()}`;
  }
  if (typeof value === "object") {
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text || "").join("");
    if ("result" in value) return cellValueToText(value.result); // formula
    if ("text" in value) return cellValueToText(value.text); // hyperlink
    if ("error" in value) return "";
  }
  return String(value);
}

async function parseUploadedRows(file) {
  const buffer = fs.readFileSync(file.path);
  const isCsv = /\.csv$/i.test(file.originalname || "");

  if (isCsv) {
    const records = parseCsvSync(buffer.toString("utf8"), {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
    return records.map(normalizeRowKeys);
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const worksheet = workbook.worksheets[0];

  let headerKeys = null;
  const rows = [];
  worksheet.eachRow((row, rowNumber) => {
    // exceljs's row.values is 1-INDEXED (index 0 is always empty) —
    // confirmed via its own documented API, not assumed.
    const values = row.values.slice(1);
    if (rowNumber === 1) {
      headerKeys = values.map((v) => String(v ?? "").trim().toLowerCase().replace(/\s+/g, "_"));
      return;
    }
    const rowObj = {};
    headerKeys.forEach((key, i) => {
      rowObj[key] = cellValueToText(values[i]).trim();
    });
    rows.push(rowObj);
  });
  return rows;
}

// A lead's phone number as the bare 10 digits the outbound routes dial,
// or null if it can't be dialed. Formatting is ignored ("(646) 801-6974",
// "+1 646-801-6974"), and an 11-digit number keeps its last 10 only when
// it starts with 1 — same rule as dialerService.js's isDialablePhoneNumber,
// including that the area code and exchange start with 2-9 (7180000001
// can't be routed).
function cleanLeadPhoneNumber(phoneNumber) {
  let digits = String(phoneNumber).replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) {
    digits = digits.slice(1);
  }
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? digits : null;
}

function cleanupStagedFile(file) {
  if (!file) return;
  fs.unlink(file.path, (err) => {
    if (err && err.code !== "ENOENT") {
      console.error(`[leadRoutes] Failed to clean up staged upload ${file.path}:`, err.message);
    }
  });
}

/*
==================================================
LEADS — template + upload
==================================================
GET /api/admin/leads/template?format=xlsx|csv
==================================================
*/
router.get("/leads/template", requireAdmin, async (req, res) => {
  const { format } = req.query;
  await sendTemplate(
    res,
    "cmx-dialer-leads-template",
    ["phone_number", "first_name", "last_name"],
    ["6468016974", "Jane", "Doe"],
    format
  );
});

/*
==================================================
POST /api/admin/leads/upload
Body (multipart): file, campaignId, mode ("preview" | "confirm"),
                  excludeDispositions (optional JSON array of disposition codes)
==================================================
UPDATED — per explicit request, CAMPAIGN SCOPE: every automatic check
below (duplicates already on file, closed out, waiting for a redial)
looks only at the campaign being uploaded to. A number already on, or
screened on, another campaign is NOT removed — except DNC (DNC list, a
DNC lead anywhere, or ever disposed Do Not Call), which is removed for
every campaign. Instead, the preview lists what those numbers were
disposed as on other campaigns and on inbound calls
(crossCampaignHistory, one entry per disposition with a count of
numbers), the admin ticks the dispositions to exclude, and the confirm
call sends them back as excludeDispositions.

UPDATED 2026-11-30 — per explicit request, ONE upload button replaces
the old Include/Exclude Duplicates pair. Two modes:

  "preview" — parses the file and reports what would be imported and
              what would be left out, and why. Inserts NOTHING — no
              list_id is even created yet.
  "confirm" — inserts what the preview said would be imported.

What gets left out (each number counted once, first match wins):
  - repeats within the file (the first occurrence is kept);
  - DNC (any campaign) and numbers closed out on THIS campaign;
  - numbers the dialer is still going to call on THIS campaign — a New
    lead not dialed yet, or a not-reached one still due a redial
    (findStillActivePhoneNumbers);
  - numbers whose other-campaign / inbound history carries a disposition
    the admin ticked (excludeDispositions).
A number already on this campaign that is none of those (e.g. it has
used up its redials) IS imported again, as a fresh lead.

The frontend calls "preview" once, shows the counts and the disposition
checkboxes, then re-submits the SAME file (kept in browser memory, no
re-selection needed) with "confirm" — see AdminLeadsSection.jsx.

Everything else (list_id generation, transaction, response shape for
imported/skipped counts) is unchanged from the original behavior.
==================================================
*/
router.post("/leads/upload", requireAdmin, upload.single("file"), async (req, res) => {
  const { campaignId, mode } = req.body;
  const file = req.file;
  let excludeDispositions = [];
  try {
    const parsed = JSON.parse(req.body.excludeDispositions || "[]");
    if (Array.isArray(parsed)) excludeDispositions = parsed.map(String);
  } catch {
    excludeDispositions = [];
  }

  try {
    if (!campaignId) {
      return res.status(400).json({ success: false, message: "campaignId is required." });
    }
    if (!file) {
      return res.status(400).json({ success: false, message: "A CSV or XLSX file is required." });
    }
    if (!["preview", "confirm"].includes(mode)) {
      return res.status(400).json({ success: false, message: 'mode must be "preview" or "confirm".' });
    }

    const rows = await parseUploadedRows(file);
    const rowsWithPhone = rows.filter((r) => r.phone_number);
    const skippedMissingPhone = rows.length - rowsWithPhone.length;

    // Per explicit request — numbers are checked HERE, on upload, rather
    // than when an agent dials: a lead that can't be dialed (the outbound
    // routes need exactly 10 digits) never makes it into vicidial_list.
    // Stored cleaned up to the bare 10 digits so duplicate checks below
    // compare like with like.
    const validRows = [];
    const invalidPhoneNumbers = [];
    for (const row of rowsWithPhone) {
      const cleaned = cleanLeadPhoneNumber(row.phone_number);
      if (cleaned) {
        validRows.push({ ...row, phone_number: cleaned });
      } else {
        invalidPhoneNumbers.push(row.phone_number);
      }
    }
    const skippedInvalidPhone = invalidPhoneNumbers.length;
    // A few examples so the admin knows what to fix, not the whole list.
    const invalidPhoneExamples = invalidPhoneNumbers.slice(0, 5);

    if (validRows.length === 0) {
      return res.status(400).json({
        success: false,
        message:
          skippedInvalidPhone > 0
            ? `No valid rows found — every phone_number is missing or isn't a valid 10-digit US number (e.g. ${invalidPhoneExamples.join(", ")}).`
            : "No valid rows found — every row is missing a phone_number.",
      });
    }

    // Repeats WITHIN the file — the first occurrence of each number is
    // kept, the rest are left out.
    const seenInFile = new Set();
    const dedupedWithinFile = [];
    let duplicatesWithinFile = 0;
    for (const row of validRows) {
      if (seenInFile.has(row.phone_number)) {
        duplicatesWithinFile++;
      } else {
        seenInFile.add(row.phone_number);
        dedupedWithinFile.push(row);
      }
    }
    const filePhones = dedupedWithinFile.map((r) => r.phone_number);

    // Which of these are already on THIS campaign's lists — only reported
    // (as re-imported) for the ones none of the rules below leave out.
    const existingPhoneSet = new Set();
    for (let i = 0; i < filePhones.length; i += 1000) {
      const chunk = filePhones.slice(i, i + 1000);
      const [existingRows] = await db.execute(
        `
          SELECT DISTINCT l.phone_number
          FROM asterisk.vicidial_list l
          JOIN asterisk.vicidial_lists vlt ON vlt.list_id = l.list_id
          WHERE vlt.campaign_id = ? AND l.phone_number IN (${chunk.map(() => "?").join(",")})
        `,
        [campaignId, ...chunk]
      );
      for (const r of existingRows) existingPhoneSet.add(r.phone_number);
    }

    // Removed automatically (counted once per number):
    //   - DNC — any campaign;
    //   - closed out ON THIS CAMPAIGN (Not Interested / Call Ended /
    //     Screening Completed / ..., or this campaign's latest call is a
    //     scheduled callback) — re-uploading must never make them callable
    //     again here;
    //   - still going to be called ON THIS CAMPAIGN — a New lead not
    //     dialed yet, or one still due a redial; the dialer is going to
    //     call them anyway.
    // See leadEligibility.js for the definitions.
    const { dnc: dncPhoneSet, closedOut: closedOutPhoneSet } = await findClosedOutPhoneNumbers(filePhones, campaignId);
    const skippedDnc = dncPhoneSet.size;
    const skippedClosedOut = closedOutPhoneSet.size;
    const { newPending: newPendingPhoneSet, redialPending: redialPendingPhoneSet } = await findStillActivePhoneNumbers(
      filePhones.filter((p) => !dncPhoneSet.has(p) && !closedOutPhoneSet.has(p)),
      campaignId
    );
    const skippedPendingNew = newPendingPhoneSet.size;
    const skippedPendingRedial = redialPendingPhoneSet.size;
    const autoRemoved = (phone) =>
      dncPhoneSet.has(phone) || closedOutPhoneSet.has(phone) || newPendingPhoneSet.has(phone) || redialPendingPhoneSet.has(phone);

    // History on OTHER campaigns and inbound calls — only removed for the
    // dispositions the admin ticked (excludeDispositions).
    const crossCampaignHistory = await findOtherCampaignHistory(
      filePhones.filter((p) => !autoRemoved(p)),
      campaignId
    );
    const excludedByChoice = new Set(
      Object.entries(crossCampaignHistory.phones)
        .filter(([, codes]) => codes.some((code) => excludeDispositions.includes(code)))
        .map(([phone]) => phone)
    );
    const skippedByDisposition = excludedByChoice.size;

    const rowsToInsert = dedupedWithinFile.filter((r) => !autoRemoved(r.phone_number) && !excludedByChoice.has(r.phone_number));
    const reimportedExisting = rowsToInsert.filter((r) => existingPhoneSet.has(r.phone_number)).length;

    if (mode === "preview") {
      return res.json({
        success: true,
        preview: true,
        totalRows: rows.length,
        skippedMissingPhone,
        skippedInvalidPhone,
        invalidPhoneExamples,
        duplicatesWithinFile,
        skippedDnc,
        skippedClosedOut,
        skippedPendingNew,
        skippedPendingRedial,
        reimportedExisting,
        crossCampaignHistory,
        wouldImport: rowsToInsert.length,
      });
    }

    if (rowsToInsert.length === 0) {
      return res.status(400).json({
        success: false,
        message:
          "No rows left to import — every valid row is a repeat within the file, DNC, closed out on this campaign, still waiting to be called on this campaign, or excluded by the dispositions you picked.",
      });
    }

    const listId = Date.now();
    const listName = `Upload_${campaignId}_${listId}`;

    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      await connection.execute(
        `INSERT INTO asterisk.vicidial_lists (list_id, list_name, campaign_id, active) VALUES (?, ?, ?, 'Y')`,
        [listId, listName, campaignId]
      );

      // Single multi-row INSERT rather than one query per row — real
      // performance difference on a lead list with hundreds/thousands
      // of rows, not just a style choice.
      const valuePlaceholders = rowsToInsert.map(() => "(?, 'NEW', ?, ?, ?, 'N', NOW())").join(", ");
      // first_name / last_name are VARCHAR(30) — cut longer values to fit
      // rather than failing the whole upload over one long cell.
      const nameField = (value) => (value ? String(value).slice(0, 30) : null);
      const insertParams = [];
      for (const row of rowsToInsert) {
        insertParams.push(listId, row.phone_number, nameField(row.first_name), nameField(row.last_name));
      }
      await connection.execute(
        `
          INSERT INTO asterisk.vicidial_list
            (list_id, status, phone_number, first_name, last_name, called_since_last_reset, entry_date)
          VALUES ${valuePlaceholders}
        `,
        insertParams
      );

      await connection.commit();
    } catch (err) {
      await connection.rollback();
      if (err.code === "ER_DUP_ENTRY") {
        return res.status(409).json({
          success: false,
          message: "A list with this exact upload timestamp already exists — please try uploading again.",
        });
      }
      throw err;
    } finally {
      connection.release();
    }

    return res.json({
      success: true,
      listId,
      listName,
      imported: rowsToInsert.length,
      skippedMissingPhone,
      skippedInvalidPhone,
      skippedDnc,
      skippedClosedOut,
      skippedPendingNew,
      skippedPendingRedial,
      skippedByDisposition,
      skippedDuplicateWithinFile: duplicatesWithinFile,
      reimportedExisting,
    });
  } catch (error) {
    console.error("POST /api/admin/leads/upload failed:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to upload leads." });
  } finally {
    cleanupStagedFile(file);
  }
});

/*
==================================================
LEADS CLEANUP — NEW, per explicit request
==================================================
Automatically finds and removes leads whose phone_number is either:
  (a) tagged SCREENING_COMPLETED in EITHER cmx_dialer.dialer_call_log
      (outbound) OR cmx_dialer.inbound_call_log (inbound) on a call
      logged to the lead's OWN campaign — per explicit request, being
      screened on another campaign doesn't remove a lead.
  (b) present in asterisk.vicidial_dnc (any campaign).

Same preview-then-confirm pattern as the upload duplicate-handling
above, and for the same reason: this deletes real lead rows, so an
admin should see the count before committing, not discover it after.

Optional campaignId scopes the check/delete to one campaign's own
lists; omitted means every campaign's leads are checked (each against
its own campaign's screenings, plus DNC).

Every deleted row is logged to cmx_dialer.deleted_leads_log first (see
006_add_deleted_leads_log.sql) — a permanent, queryable audit trail,
not a one-off backup table, since this is meant to run repeatedly over
time.

The logic itself lives in services/leadCleanupService.js, which also
runs it automatically every hour (all campaigns, no preview) in case
nobody clicks the button.
==================================================
*/

router.post("/leads/cleanup/preview", requireAdmin, async (req, res) => {
  try {
    const { campaignId } = req.body;
    const toClean = await leadCleanupService.findLeadsToClean(campaignId || null);
    const dncCount = toClean.filter((r) => r.reason === "DNC").length;
    const screeningCompletedCount = toClean.filter((r) => r.reason === "SCREENING_COMPLETED").length;

    return res.json({
      success: true,
      preview: true,
      totalToDelete: toClean.length,
      dncCount,
      screeningCompletedCount,
      // A small sample for the admin to sanity-check before
      // confirming — not the full list, this could be thousands of
      // rows across all campaigns.
      sample: toClean.slice(0, 20).map((r) => ({
        phoneNumber: r.phone_number,
        firstName: r.first_name,
        lastName: r.last_name,
        campaignId: r.campaign_id,
        reason: r.reason,
      })),
    });
  } catch (error) {
    console.error("POST /api/admin/leads/cleanup/preview failed:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to check leads for cleanup." });
  }
});

router.post("/leads/cleanup/confirm", requireAdmin, async (req, res) => {
  try {
    const { campaignId } = req.body;
    const { deleted } = await leadCleanupService.runLeadCleanup({
      campaignId: campaignId || null,
      appUserId: req.session.agent.appUserId,
    });
    return res.json({ success: true, deleted });
  } catch (error) {
    console.error("POST /api/admin/leads/cleanup/confirm failed:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to clean up leads." });
  }
});

/*
==================================================
DELETE LEADS BY PHONE NUMBER
==================================================
POST /api/admin/leads/delete-by-phone
Body (multipart): campaignId, mode ("preview" | "confirm"),
                  phoneNumbers (typed/pasted, optional), file (CSV/XLSX, optional)

Per explicit request — an admin picks a campaign, then types/pastes phone
numbers and/or imports a CSV/XLSX of them, and every lead in THAT campaign
with one of those numbers is deleted. Same preview-then-confirm flow as
Clean Up Leads, and the same permanent log (cmx_dialer.deleted_leads_log,
reason 'MANUAL_DELETE' — needs sql/011_add_manual_delete_reason.sql).

Numbers are matched on the bare 10 digits (formatting ignored, a leading
1 dropped), and against leads stored either way ("1" + 10 too). Unlike
upload, a number doesn't have to be dialable — removing an undialable
lead is one of the reasons to use this. A lead whose number is on a live
call right now is left alone and reported.
==================================================
*/
const DELETE_BY_PHONE_LOOKUP_CHUNK = 500;

// Bare 10 digits, or null — formatting ignored, a leading 1 dropped.
function phoneNumberForDelete(value) {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) {
    digits = digits.slice(1);
  }
  return digits.length === 10 ? digits : null;
}

// The phone numbers in an uploaded file: its phone_number column, or —
// for a plain list with some other header, or none at all — the first
// column (a headerless file's first number lands in the header row).
async function phoneValuesFromFile(file) {
  const rows = await parseUploadedRows(file);
  if (rows.length === 0) return [];
  if (rows.some((r) => "phone_number" in r)) return rows.map((r) => r.phone_number);
  const firstKey = Object.keys(rows[0])[0];
  const values = rows.map((r) => r[firstKey]);
  return phoneNumberForDelete(firstKey) ? [firstKey, ...values] : values;
}

async function manualDeleteReasonExists() {
  const [rows] = await db.execute(
    `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = 'cmx_dialer' AND TABLE_NAME = 'deleted_leads_log' AND COLUMN_NAME = 'reason'`
  );
  return rows.length > 0 && String(rows[0].COLUMN_TYPE).includes("'MANUAL_DELETE'");
}

router.get("/leads/delete-template", requireAdmin, async (req, res) => {
  const { format } = req.query;
  await sendTemplate(res, "cmx-dialer-delete-leads-template", ["phone_number"], ["6468016974"], format);
});

router.post("/leads/delete-by-phone", requireAdmin, upload.single("file"), async (req, res) => {
  const { campaignId, mode, phoneNumbers } = req.body;
  const file = req.file;

  try {
    if (!campaignId) {
      return res.status(400).json({ success: false, message: "Select a campaign first." });
    }
    if (!["preview", "confirm"].includes(mode)) {
      return res.status(400).json({ success: false, message: 'mode must be "preview" or "confirm".' });
    }

    // One number per line / comma / semicolon, so a formatted number with
    // spaces ("(646) 801-6974") stays whole; an entry that isn't one number
    // ("6468016974 7180000001" on one line) is split on whitespace instead.
    const rawValues = String(phoneNumbers || "")
      .split(/[\r\n,;]+/)
      .flatMap((entry) => (phoneNumberForDelete(entry) ? [entry] : entry.split(/\s+/)))
      .filter(Boolean);
    if (file) rawValues.push(...(await phoneValuesFromFile(file)));
    const nonBlank = rawValues.map((v) => String(v ?? "").trim()).filter(Boolean);

    const wanted = new Set();
    const invalid = [];
    for (const value of nonBlank) {
      const cleaned = phoneNumberForDelete(value);
      if (cleaned) wanted.add(cleaned);
      else invalid.push(value);
    }
    if (wanted.size === 0) {
      return res.status(400).json({
        success: false,
        message:
          invalid.length > 0
            ? `No valid phone numbers found — each needs 10 digits (or 11 starting with 1), e.g. ${invalid.slice(0, 5).join(", ")}.`
            : "Enter or import at least one phone number.",
      });
    }

    const numbers = [...wanted];
    const leads = [];
    for (let i = 0; i < numbers.length; i += DELETE_BY_PHONE_LOOKUP_CHUNK) {
      const chunk = numbers.slice(i, i + DELETE_BY_PHONE_LOOKUP_CHUNK);
      const both = [...chunk, ...chunk.map((n) => `1${n}`)];
      const [rows] = await db.execute(
        `
          SELECT l.lead_id, l.list_id, vlt.campaign_id, l.phone_number, l.first_name, l.last_name, l.status
          FROM asterisk.vicidial_list l
          JOIN asterisk.vicidial_lists vlt ON vlt.list_id = l.list_id
          WHERE vlt.campaign_id = ? AND l.phone_number IN (${both.map(() => "?").join(",")})
        `,
        [campaignId, ...both]
      );
      leads.push(...rows);
    }

    const inCallNumbers = new Set(
      Object.values(dialerService.getActiveCallPhoneNumbers()).map(phoneNumberForDelete).filter(Boolean)
    );
    const toDelete = [];
    const inCall = [];
    for (const lead of leads) {
      if (inCallNumbers.has(phoneNumberForDelete(lead.phone_number))) inCall.push(lead);
      else toDelete.push({ ...lead, reason: "MANUAL_DELETE" });
    }
    const matchedNumbers = new Set(leads.map((l) => phoneNumberForDelete(l.phone_number)));
    const notFound = numbers.filter((n) => !matchedNumbers.has(n));

    const migrationMissing = !(await manualDeleteReasonExists());
    const summary = {
      campaignId,
      numbersEntered: numbers.length,
      invalidCount: invalid.length,
      invalidExamples: invalid.slice(0, 5),
      notFoundCount: notFound.length,
      notFoundExamples: notFound.slice(0, 5),
      inCallCount: inCall.length,
    };

    if (mode === "preview") {
      return res.json({
        success: true,
        preview: true,
        ...summary,
        totalToDelete: toDelete.length,
        migrationMissing,
        // A sample to sanity-check before confirming — not the full list.
        sample: toDelete.slice(0, 20).map((r) => ({
          phoneNumber: r.phone_number,
          firstName: r.first_name,
          lastName: r.last_name,
          status: r.status,
          listId: r.list_id,
        })),
      });
    }

    if (migrationMissing) {
      return res.status(500).json({
        success: false,
        message: "Deleting by phone number needs sql/011_add_manual_delete_reason.sql run on the database first. Nothing was deleted.",
      });
    }
    if (toDelete.length > 0) {
      await leadCleanupService.logAndDeleteLeads(toDelete, req.session.agent.appUserId);
    }
    return res.json({ success: true, ...summary, deleted: toDelete.length });
  } catch (error) {
    console.error("POST /api/admin/leads/delete-by-phone failed:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to delete leads." });
  } finally {
    cleanupStagedFile(file);
  }
});

/*
==================================================
DNC — template + upload + list
==================================================
asterisk.vicidial_dnc has exactly ONE column, phone_number, as its own
sole primary key (confirmed via DESCRIBE) — no campaign scoping, no
timestamp, no source tracking. Global and dead simple by design.
==================================================
*/
router.get("/dnc/template", requireAdmin, async (req, res) => {
  const { format } = req.query;
  await sendTemplate(res, "cmx-dialer-dnc-template", ["phone_number"], ["6468016974"], format);
});

router.get("/dnc", requireAdmin, async (req, res) => {
  try {
    const [rows] = await db.execute(`SELECT phone_number FROM asterisk.vicidial_dnc ORDER BY phone_number ASC LIMIT 5000`);
    return res.json({ success: true, entries: rows, count: rows.length });
  } catch (error) {
    console.error("GET /api/admin/dnc failed:", error);
    return res.status(500).json({ success: false, message: "Failed to load DNC list." });
  }
});

router.post("/dnc/upload", requireAdmin, upload.single("file"), async (req, res) => {
  const file = req.file;
  if (!file) {
    return res.status(400).json({ success: false, message: "A CSV or XLSX file is required." });
  }

  try {
    const rows = await parseUploadedRows(file);
    const validRows = rows.filter((r) => r.phone_number);
    const skippedCount = rows.length - validRows.length;

    if (validRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid rows found — every row is missing a phone_number.",
      });
    }

    // INSERT IGNORE — phone_number is the table's own PK, so a number
    // already on the list is a harmless no-op, not an error, exactly
    // like the automatic DNC-on-disposition insert in
    // dialerService.js's saveDisposition().
    const valuePlaceholders = validRows.map(() => "(?)").join(", ");
    const params = validRows.map((r) => r.phone_number);
    const [result] = await db.execute(
      `INSERT IGNORE INTO asterisk.vicidial_dnc (phone_number) VALUES ${valuePlaceholders}`,
      params
    );

    return res.json({
      success: true,
      imported: result.affectedRows,
      duplicates: validRows.length - result.affectedRows,
      skipped: skippedCount,
    });
  } catch (error) {
    console.error("POST /api/admin/dnc/upload failed:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to upload DNC list." });
  } finally {
    cleanupStagedFile(file);
  }
});

/*
==================================================
AUTODIAL RULES — per campaign
==================================================
GET returns the stored rules, or the SQL table's own defaults if this
campaign has never had rules saved yet (rather than a 404 — every
outbound campaign implicitly HAS default rules, they just haven't been
customized). PUT upserts.

Per explicit request the three per-outcome limits (busy / no answer /
machine) and the minimum gap between attempts are replaced by ONE setting:
max calls per phone number per day (see leadEligibility.js's
CALLS_TO_NUMBER_TODAY_SQL). It's stored in all three existing
max_attempts_* columns so no schema change was needed — the dialer reads
max_attempts_no_answer. attempt_interval_minutes is no longer used.
==================================================
*/
/*
==================================================
LEAD DIALING — pause / start per campaign
==================================================
Per explicit request. While a campaign is paused, no leads are handed out
(Dial Next Number / Auto Dial stop) even with leads left; manual dials and
callbacks still work. See leadDialingService.js.
==================================================
*/
router.get("/leads/lead-dialing", requireAdmin, async (req, res) => {
  try {
    const paused = await leadDialingService.getPausedCampaignIds();
    return res.json({ success: true, pausedCampaignIds: [...paused] });
  } catch (error) {
    console.error("GET /api/admin/leads/lead-dialing failed:", error);
    return res.status(500).json({ success: false, message: "Failed to load lead dialing status." });
  }
});

router.put("/campaigns/:campaignId/lead-dialing", requireAdmin, async (req, res) => {
  try {
    const { campaignId } = req.params;
    const paused = Boolean(req.body && req.body.paused);
    await leadDialingService.setLeadDialingPaused(campaignId, paused, req.session.agent.appUserId);
    return res.json({ success: true, campaignId, paused });
  } catch (error) {
    if (error.code === "MIGRATION_MISSING") {
      return res.status(503).json({ success: false, message: error.message });
    }
    console.error(`PUT /api/admin/campaigns/${req.params.campaignId}/lead-dialing failed:`, error);
    return res.status(500).json({ success: false, message: "Failed to update lead dialing." });
  }
});

const AUTODIAL_RULE_DEFAULTS = {
  maxCallsPerNumberPerDay: 3,
  callingDays: "mon-fri",
  callingStartTime: "09:00",
  callingEndTime: "18:00",
};

router.get("/campaigns/:campaignId/autodial-rules", requireAdmin, async (req, res) => {
  try {
    const { campaignId } = req.params;
    const [rows] = await db.execute(
      `SELECT max_attempts_no_answer, calling_days, calling_start_time, calling_end_time
       FROM cmx_dialer.campaign_autodial_rules WHERE campaign_id = ?`,
      [campaignId]
    );

    if (rows.length === 0) {
      return res.json({ success: true, rules: AUTODIAL_RULE_DEFAULTS, isDefault: true });
    }

    const r = rows[0];
    return res.json({
      success: true,
      rules: {
        maxCallsPerNumberPerDay: r.max_attempts_no_answer,
        callingDays: r.calling_days,
        callingStartTime: r.calling_start_time,
        callingEndTime: r.calling_end_time,
      },
      isDefault: false,
    });
  } catch (error) {
    console.error(`GET /api/admin/campaigns/${req.params.campaignId}/autodial-rules failed:`, error);
    return res.status(500).json({ success: false, message: "Failed to load autodial rules." });
  }
});

router.put("/campaigns/:campaignId/autodial-rules", requireAdmin, async (req, res) => {
  try {
    const { campaignId } = req.params;
    const { maxCallsPerNumberPerDay, callingDays, callingStartTime, callingEndTime } = req.body;

    const maxCalls = Number(maxCallsPerNumberPerDay ?? AUTODIAL_RULE_DEFAULTS.maxCallsPerNumberPerDay);
    if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 20) {
      return res.status(400).json({ success: false, message: "Max calls per number per day must be a whole number from 1 to 20." });
    }

    await db.execute(
      `
        INSERT INTO cmx_dialer.campaign_autodial_rules
          (campaign_id, max_attempts_busy, max_attempts_no_answer, max_attempts_machine,
           calling_days, calling_start_time, calling_end_time)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          max_attempts_busy = VALUES(max_attempts_busy),
          max_attempts_no_answer = VALUES(max_attempts_no_answer),
          max_attempts_machine = VALUES(max_attempts_machine),
          calling_days = VALUES(calling_days),
          calling_start_time = VALUES(calling_start_time),
          calling_end_time = VALUES(calling_end_time)
      `,
      [
        campaignId,
        maxCalls,
        maxCalls,
        maxCalls,
        callingDays || AUTODIAL_RULE_DEFAULTS.callingDays,
        callingStartTime || AUTODIAL_RULE_DEFAULTS.callingStartTime,
        callingEndTime || AUTODIAL_RULE_DEFAULTS.callingEndTime,
      ]
    );

    return res.json({ success: true });
  } catch (error) {
    console.error(`PUT /api/admin/campaigns/${req.params.campaignId}/autodial-rules failed:`, error);
    return res.status(500).json({ success: false, message: "Failed to save autodial rules." });
  }
});

module.exports = router;