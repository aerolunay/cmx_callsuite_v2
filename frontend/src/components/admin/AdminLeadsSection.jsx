import { useEffect, useState } from "react";
import { api } from "../../api";
import LoadingSpinner from "../LoadingSpinner";
import { inboundDispositionLabel, outboundLabel } from "../../utils/snapshot";

// A disposition code's label, whether it came from an outbound or inbound call.
function anyDispositionLabel(code) {
  const label = outboundLabel(code);
  return label !== code ? label : inboundDispositionLabel(code);
}

/*
==================================================
ADMIN LEADS / AUTO-DIAL SECTION — Phase 1
==================================================
Three parts: Upload Leads (assigns to an outbound-only campaign —
Blended excluded per explicit request), Autodial Rules (per selected
campaign — max attempts per outcome, interval, calling hours), and
DNC Management (upload + count + pre-dial check already wired into
dialerService.js's getNextLead()).

This is Phase 1 only — data & rules. The actual engine that reads
these rules and dials leads unattended (Phase 2) does not exist yet;
nothing on this page originates a call.

Only outbound campaigns are ever selectable here — fetched via
getAdminCampaigns("type=OUTBOUND"), which filters server-side on
cmx_dialer.campaign_settings.campaign_type, not just hidden client-side.
==================================================
*/

const DAYS = [
  { key: "mon", label: "Mon" },
  { key: "tue", label: "Tue" },
  { key: "wed", label: "Wed" },
  { key: "thu", label: "Thu" },
  { key: "fri", label: "Fri" },
  { key: "sat", label: "Sat" },
  { key: "sun", label: "Sun" },
];

// Same day-range<->array helpers already proven in
// AdminCampaignsSection.jsx for business hours — duplicated here
// rather than shared, since these two components have no other reason
// to be coupled together.
function daysStringToArray(str) {
  if (!str) return ["mon", "tue", "wed", "thu", "fri"];
  if (str.includes("-") && !str.includes(",")) {
    const order = DAYS.map((d) => d.key);
    const [start, end] = str.split("-");
    const startIdx = order.indexOf(start);
    const endIdx = order.indexOf(end);
    if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
      return order.slice(startIdx, endIdx + 1);
    }
  }
  return str.split(",").map((s) => s.trim());
}

function daysArrayToString(arr) {
  const order = DAYS.map((d) => d.key);
  const sorted = [...arr].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const indices = sorted.map((d) => order.indexOf(d));
  const isContiguous = indices.every((idx, i) => i === 0 || idx === indices[i - 1] + 1);
  if (isContiguous && sorted.length > 1) {
    return `${sorted[0]}-${sorted[sorted.length - 1]}`;
  }
  return sorted.join(",");
}

export default function AdminLeadsSection() {
  const [outboundCampaigns, setOutboundCampaigns] = useState([]);
  const [campaignsLoading, setCampaignsLoading] = useState(true);

  // Lead Dialing — per explicit request: pause / start handing out leads
  // per campaign. Manual dials and callbacks keep working while paused.
  const [pausedCampaignIds, setPausedCampaignIds] = useState(new Set());
  const [leadDialingBusyId, setLeadDialingBusyId] = useState(null);
  const [leadDialingError, setLeadDialingError] = useState("");

  // Upload Leads
  const [uploadCampaignId, setUploadCampaignId] = useState("");
  const [uploadFile, setUploadFile] = useState(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadPreview, setUploadPreview] = useState(null);
  const [uploadResult, setUploadResult] = useState(null);
  const [uploadError, setUploadError] = useState("");
  // Per explicit request — dispositions from OTHER campaigns / inbound calls
  // the admin ticked to exclude from this upload (see leadRoutes.js).
  const [uploadExcludeDispositions, setUploadExcludeDispositions] = useState([]);

  // Clean Up Leads (SCREENING_COMPLETED + DNC) — NEW
  const [cleanupCampaignId, setCleanupCampaignId] = useState("");
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupPreview, setCleanupPreview] = useState(null);
  const [cleanupResult, setCleanupResult] = useState(null);
  const [cleanupError, setCleanupError] = useState("");

  // Delete Leads by Phone Number — per explicit request
  const [deleteCampaignId, setDeleteCampaignId] = useState("");
  const [deletePhoneText, setDeletePhoneText] = useState("");
  const [deleteFile, setDeleteFile] = useState(null);
  const [deleteFileInputKey, setDeleteFileInputKey] = useState(0); // bumped to clear the file picker
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deletePreview, setDeletePreview] = useState(null);
  const [deleteResult, setDeleteResult] = useState(null);
  const [deleteError, setDeleteError] = useState("");

  // Autodial Rules
  const [rulesCampaignId, setRulesCampaignId] = useState("");
  // Per explicit request — one daily call limit per phone number replaces
  // the old per-outcome limits and the gap between attempts.
  const [maxCallsPerNumberPerDay, setMaxCallsPerNumberPerDay] = useState(3);
  const [selectedDays, setSelectedDays] = useState(["mon", "tue", "wed", "thu", "fri"]);
  const [callingStartTime, setCallingStartTime] = useState("09:00");
  const [callingEndTime, setCallingEndTime] = useState("18:00");
  const [rulesLoading, setRulesLoading] = useState(false);
  const [rulesBusy, setRulesBusy] = useState(false);
  const [rulesSuccess, setRulesSuccess] = useState("");
  const [rulesError, setRulesError] = useState("");

  // DNC
  const [dncCount, setDncCount] = useState(null);
  const [dncFile, setDncFile] = useState(null);
  const [dncBusy, setDncBusy] = useState(false);
  const [dncResult, setDncResult] = useState(null);
  const [dncError, setDncError] = useState("");

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: load-on-mount is this component's whole data-fetch pattern, same as every other list/table in this app.
    setCampaignsLoading(true);
    api
      .getAdminCampaigns("type=OUTBOUND")
      .then((data) => setOutboundCampaigns(data.campaigns || []))
      .catch(() => {})
      .finally(() => setCampaignsLoading(false));

    api
      .getDncList()
      .then((data) => setDncCount(data.count))
      .catch(() => {});

    api
      .getLeadDialing()
      .then((data) => setPausedCampaignIds(new Set(data.pausedCampaignIds || [])))
      .catch((err) => setLeadDialingError(err.message));
  }, []);

  async function handleToggleLeadDialing(campaignId) {
    const pause = !pausedCampaignIds.has(campaignId);
    if (
      pause &&
      !window.confirm(
        `Pause lead dialing for ${campaignId}? Dial Next Number and Auto Dial stop handing out leads until you start it again. Calls already in progress continue, and agents can still make manual dials and callbacks.`
      )
    ) {
      return;
    }
    setLeadDialingError("");
    setLeadDialingBusyId(campaignId);
    try {
      await api.setLeadDialingPaused(campaignId, pause);
      setPausedCampaignIds((prev) => {
        const next = new Set(prev);
        if (pause) next.add(campaignId);
        else next.delete(campaignId);
        return next;
      });
    } catch (err) {
      setLeadDialingError(err.message);
    } finally {
      setLeadDialingBusyId(null);
    }
  }

  useEffect(() => {
    if (!rulesCampaignId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: load-on-campaign-change is this component's whole data-fetch pattern, same as every other list/table in this app.
    setRulesLoading(true);
    setRulesError("");
    api
      .getAutodialRules(rulesCampaignId)
      .then((data) => {
        const r = data.rules;
        setMaxCallsPerNumberPerDay(r.maxCallsPerNumberPerDay);
        setSelectedDays(daysStringToArray(r.callingDays));
        setCallingStartTime(r.callingStartTime);
        setCallingEndTime(r.callingEndTime);
      })
      .catch((err) => setRulesError(err.message))
      .finally(() => setRulesLoading(false));
  }, [rulesCampaignId]);

  function toggleDay(dayKey) {
    setSelectedDays((prev) => (prev.includes(dayKey) ? prev.filter((d) => d !== dayKey) : [...prev, dayKey]));
  }

  /*
  ==================================================
  Upload flow — NEW two-step preview-then-confirm, per explicit
  request. Step 1 uploads the file with mode="preview" (parses and
  reports what will be imported / left out, inserts nothing). Step 2
  re-submits the SAME File object (kept in uploadFile state — the
  browser doesn't need the file re-selected from the picker to send it
  again) with mode="confirm" — one Import button, per explicit request
  (the old Include/Exclude Duplicates pair is gone; see leadRoutes.js).
  ==================================================
  */
  async function handleUploadSubmit(e) {
    e.preventDefault();
    if (!uploadCampaignId || !uploadFile) return;
    setUploadBusy(true);
    setUploadError("");
    setUploadResult(null);
    setUploadPreview(null);
    setUploadExcludeDispositions([]);
    try {
      const formData = new FormData();
      formData.append("campaignId", uploadCampaignId);
      formData.append("file", uploadFile);
      formData.append("mode", "preview");
      const preview = await api.uploadLeads(formData);
      setUploadPreview(preview);
    } catch (err) {
      setUploadError(err.message);
    } finally {
      setUploadBusy(false);
    }
  }

  async function handleToggleExcludeDisposition(code) {
    const next = uploadExcludeDispositions.includes(code)
      ? uploadExcludeDispositions.filter((c) => c !== code)
      : [...uploadExcludeDispositions, code];
    setUploadExcludeDispositions(next);
    setUploadBusy(true);
    setUploadError("");
    try {
      const formData = new FormData();
      formData.append("campaignId", uploadCampaignId);
      formData.append("file", uploadFile);
      formData.append("mode", "preview");
      formData.append("excludeDispositions", JSON.stringify(next));
      setUploadPreview(await api.uploadLeads(formData));
    } catch (err) {
      setUploadError(err.message);
    } finally {
      setUploadBusy(false);
    }
  }

  async function handleUploadConfirm() {
    setUploadBusy(true);
    setUploadError("");
    try {
      const formData = new FormData();
      formData.append("campaignId", uploadCampaignId);
      formData.append("file", uploadFile);
      formData.append("mode", "confirm");
      formData.append("excludeDispositions", JSON.stringify(uploadExcludeDispositions));
      const result = await api.uploadLeads(formData);
      setUploadResult(result);
      setUploadPreview(null);
      setUploadFile(null);
      setUploadExcludeDispositions([]);
    } catch (err) {
      setUploadError(err.message);
    } finally {
      setUploadBusy(false);
    }
  }

  function handleUploadCancel() {
    setUploadPreview(null);
    setUploadExcludeDispositions([]);
  }

  /*
  ==================================================
  Clean Up Leads — NEW. Same preview-then-confirm pattern as upload,
  for the same reason: this deletes real lead rows, so an admin sees
  the count before committing, not after.
  ==================================================
  */
  async function handleCleanupCheck() {
    setCleanupBusy(true);
    setCleanupError("");
    setCleanupResult(null);
    setCleanupPreview(null);
    try {
      const preview = await api.previewLeadsCleanup(cleanupCampaignId);
      setCleanupPreview(preview);
    } catch (err) {
      setCleanupError(err.message);
    } finally {
      setCleanupBusy(false);
    }
  }

  async function handleCleanupConfirm() {
    setCleanupBusy(true);
    setCleanupError("");
    try {
      const result = await api.confirmLeadsCleanup(cleanupCampaignId);
      setCleanupResult(result);
      setCleanupPreview(null);
    } catch (err) {
      setCleanupError(err.message);
    } finally {
      setCleanupBusy(false);
    }
  }

  function handleCleanupCancel() {
    setCleanupPreview(null);
  }

  /*
  ==================================================
  Delete Leads by Phone Number — per explicit request. Campaign first,
  then typed/pasted numbers and/or a CSV/XLSX; same preview-then-confirm
  pattern as Clean Up Leads, re-sending the same numbers and file.
  ==================================================
  */
  function buildDeleteFormData(mode) {
    const formData = new FormData();
    formData.append("campaignId", deleteCampaignId);
    formData.append("mode", mode);
    formData.append("phoneNumbers", deletePhoneText);
    if (deleteFile) formData.append("file", deleteFile);
    return formData;
  }

  async function handleDeleteCheck(e) {
    e.preventDefault();
    if (!deleteCampaignId) return;
    if (!deletePhoneText.trim() && !deleteFile) {
      setDeleteError("Enter phone numbers or choose a file.");
      return;
    }
    setDeleteBusy(true);
    setDeleteError("");
    setDeleteResult(null);
    setDeletePreview(null);
    try {
      setDeletePreview(await api.deleteLeadsByPhone(buildDeleteFormData("preview")));
    } catch (err) {
      setDeleteError(err.message);
    } finally {
      setDeleteBusy(false);
    }
  }

  async function handleDeleteConfirm() {
    if (
      !window.confirm(
        `Permanently delete ${deletePreview.totalToDelete} lead(s) from ${deleteCampaignId}? They're logged, but this can't be undone from here.`
      )
    ) {
      return;
    }
    setDeleteBusy(true);
    setDeleteError("");
    try {
      setDeleteResult(await api.deleteLeadsByPhone(buildDeleteFormData("confirm")));
      setDeletePreview(null);
      setDeletePhoneText("");
      setDeleteFile(null);
      setDeleteFileInputKey((k) => k + 1);
    } catch (err) {
      setDeleteError(err.message);
    } finally {
      setDeleteBusy(false);
    }
  }

  function handleDeleteCancel() {
    setDeletePreview(null);
  }

  async function handleRulesSubmit(e) {
    e.preventDefault();
    if (!rulesCampaignId) return;
    setRulesBusy(true);
    setRulesError("");
    setRulesSuccess("");
    try {
      await api.updateAutodialRules(rulesCampaignId, {
        maxCallsPerNumberPerDay: Number(maxCallsPerNumberPerDay),
        callingDays: daysArrayToString(selectedDays),
        callingStartTime,
        callingEndTime,
      });
      setRulesSuccess("Autodial rules saved.");
    } catch (err) {
      setRulesError(err.message);
    } finally {
      setRulesBusy(false);
    }
  }

  async function handleDncSubmit(e) {
    e.preventDefault();
    if (!dncFile) return;
    setDncBusy(true);
    setDncError("");
    setDncResult(null);
    try {
      const formData = new FormData();
      formData.append("file", dncFile);
      const result = await api.uploadDnc(formData);
      setDncResult(result);
      setDncFile(null);
      const refreshed = await api.getDncList();
      setDncCount(refreshed.count);
    } catch (err) {
      setDncError(err.message);
    } finally {
      setDncBusy(false);
    }
  }

  return (
    <>
      <h3>Leads &amp; Auto-Dial</h3>
      <p style={{ fontSize: 13, color: "#888", marginTop: -6 }}>
        Phase 1 — lead upload, autodial rule configuration, and DNC management. The automated
        dialing engine that actually enforces these rules is a separate, future phase; nothing
        here places a call on its own.
      </p>

      {/* ================= LEAD DIALING ================= */}
      <div className="card" style={{ marginBottom: 20 }}>
        <h4>Lead Dialing</h4>
        <p style={{ fontSize: 13, color: "#888", marginTop: 0 }}>
          Pause to stop Dial Next Number and Auto Dial from handing out leads, even if leads are left. Calls in
          progress continue, and agents can still make manual dials and callbacks.
        </p>
        {leadDialingError && <div className="error">{leadDialingError}</div>}
        {campaignsLoading ? (
          <LoadingSpinner label="Loading campaigns…" compact />
        ) : outboundCampaigns.length === 0 ? (
          <p>No outbound campaigns.</p>
        ) : (
          <table className="call-log-table">
            <thead>
              <tr>
                <th>Campaign</th>
                <th>Lead Dialing</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {outboundCampaigns.map((c) => {
                const paused = pausedCampaignIds.has(c.campaign_id);
                return (
                  <tr key={c.campaign_id}>
                    <td>
                      {c.campaign_name} ({c.campaign_id})
                    </td>
                    <td>
                      <span className="badge" style={paused ? { background: "#fef3c7", color: "#92400e" } : undefined}>
                        {paused ? "Paused" : "Running"}
                      </span>
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <button
                        type="button"
                        className="button-secondary"
                        onClick={() => handleToggleLeadDialing(c.campaign_id)}
                        disabled={leadDialingBusyId === c.campaign_id}
                      >
                        {leadDialingBusyId === c.campaign_id ? "Saving…" : paused ? "Start" : "Pause"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* ================= UPLOAD LEADS ================= */}
      <div className="card" style={{ marginBottom: 20 }}>
        <h4>Upload Leads</h4>
        {uploadError && <div className="error">{uploadError}</div>}
        {uploadResult && (
          <div className="success">
            Imported {uploadResult.imported} lead{uploadResult.imported === 1 ? "" : "s"}
            {uploadResult.skippedMissingPhone > 0 ? ` (${uploadResult.skippedMissingPhone} row(s) skipped — missing phone number)` : ""}
            {uploadResult.skippedInvalidPhone > 0 ? ` (${uploadResult.skippedInvalidPhone} row(s) skipped — phone number isn't 10 digits)` : ""}
            {uploadResult.skippedDuplicateWithinFile > 0 ? ` (${uploadResult.skippedDuplicateWithinFile} repeated row(s) within the file skipped)` : ""}
            {uploadResult.skippedPendingNew > 0 ? ` (${uploadResult.skippedPendingNew} number(s) already waiting as new leads left out)` : ""}
            {uploadResult.skippedDnc > 0 ? ` (${uploadResult.skippedDnc} DNC number(s) removed)` : ""}
            {uploadResult.skippedClosedOut > 0 ? ` (${uploadResult.skippedClosedOut} number(s) already closed out on this campaign removed)` : ""}
            {uploadResult.skippedByDisposition > 0 ? ` (${uploadResult.skippedByDisposition} number(s) excluded by the dispositions you picked)` : ""}
            {uploadResult.skippedPendingRedial > 0 ? ` (${uploadResult.skippedPendingRedial} number(s) still active for redial left out)` : ""}
            {uploadResult.reimportedExisting > 0 ? ` (${uploadResult.reimportedExisting} of them were already on this campaign, no longer being dialed)` : ""}.
          </div>
        )}

        <p style={{ fontSize: 13 }}>
          <a href="/api/admin/leads/template?format=xlsx">Download XLSX template</a>
          {" · "}
          <a href="/api/admin/leads/template?format=csv">Download CSV template</a>
        </p>

        {!uploadPreview ? (
          <form onSubmit={handleUploadSubmit}>
            <label className="comments-label">Campaign (Outbound only — Blended excluded)</label>
            <select value={uploadCampaignId} onChange={(e) => setUploadCampaignId(e.target.value)} required>
              <option value="">Select a campaign…</option>
              {outboundCampaigns.map((c) => (
                <option key={c.campaign_id} value={c.campaign_id}>
                  {c.campaign_name} ({c.campaign_id})
                </option>
              ))}
            </select>
            {!campaignsLoading && outboundCampaigns.length === 0 && (
              <p style={{ fontSize: 13, color: "#888" }}>
                No Outbound campaigns exist yet — create one under "Campaigns" (Campaign Type:
                Outbound) first.
              </p>
            )}

            <label className="comments-label">Lead File (CSV or XLSX)</label>
            <input
              type="file"
              accept=".csv,.xlsx"
              onChange={(e) => setUploadFile(e.target.files?.[0] || null)}
              required
            />

            <div style={{ marginTop: 14 }}>
              <button className="button-secondary" type="submit" disabled={uploadBusy}>
                {uploadBusy ? "Checking…" : "Upload Leads"}
              </button>
            </div>
          </form>
        ) : (
          <div>
            <p>
              <strong>{uploadPreview.totalRows}</strong> row(s) found
              {uploadPreview.skippedMissingPhone > 0 ? `, ${uploadPreview.skippedMissingPhone} missing a phone number` : ""}.
            </p>
            {uploadPreview.skippedInvalidPhone > 0 && (
              <div className="error">
                {uploadPreview.skippedInvalidPhone} row(s) will be skipped — the phone number isn't 10 digits
                (or 11 starting with 1), e.g. {uploadPreview.invalidPhoneExamples.join(", ")}.
              </div>
            )}
            <ul style={{ fontSize: 14, marginTop: 4 }}>
              {uploadPreview.duplicatesWithinFile > 0 && (
                <li>{uploadPreview.duplicatesWithinFile} repeated row(s) within this file will be left out (first one kept)</li>
              )}
              {uploadPreview.skippedDnc > 0 && (
                <li>{uploadPreview.skippedDnc} number(s) will be removed automatically — DNC (any campaign)</li>
              )}
              {uploadPreview.skippedClosedOut > 0 && (
                <li>
                  {uploadPreview.skippedClosedOut} number(s) will be removed automatically — already closed out on this
                  campaign (Not Interested, Call Ended, Screening Completed, or a scheduled callback)
                </li>
              )}
              {uploadPreview.skippedPendingNew > 0 && (
                <li>
                  {uploadPreview.skippedPendingNew} number(s) will be left out — already on this campaign as a new lead
                  not dialed yet
                </li>
              )}
              {uploadPreview.skippedPendingRedial > 0 && (
                <li>
                  {uploadPreview.skippedPendingRedial} number(s) will be left out — still active for redial on this
                  campaign
                </li>
              )}
              {uploadPreview.reimportedExisting > 0 && (
                <li>
                  {uploadPreview.reimportedExisting} number(s) already on this campaign but no longer being dialed will be
                  imported again as new leads
                </li>
              )}
            </ul>

            {/* Per explicit request — history on OTHER campaigns and inbound
                calls never removes a number on its own; tick a disposition
                to exclude every number that carries it. */}
            {uploadPreview.crossCampaignHistory?.dispositions?.length > 0 && (
              <div className="card" style={{ margin: "10px 0", padding: 12 }}>
                <strong style={{ fontSize: 14 }}>Already called on other campaigns or inbound</strong>
                <p style={{ fontSize: 13, color: "#667085", margin: "4px 0 8px" }}>
                  These numbers stay in the upload unless you tick a disposition below. A number can carry more than
                  one disposition.
                </p>
                {uploadPreview.crossCampaignHistory.dispositions.map((d) => (
                  <label key={d.code} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, padding: "3px 0" }}>
                    <input
                      type="checkbox"
                      checked={uploadExcludeDispositions.includes(d.code)}
                      disabled={uploadBusy}
                      onChange={() => handleToggleExcludeDisposition(d.code)}
                    />
                    Exclude {d.count} lead{d.count === 1 ? "" : "s"} tagged as {anyDispositionLabel(d.code)}
                  </label>
                ))}
              </div>
            )}
            <p style={{ fontSize: 14 }}>
              <strong>Will import {uploadPreview.wouldImport} lead(s).</strong>
            </p>
            <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
              <button
                className="button-secondary"
                type="button"
                disabled={uploadBusy || !uploadPreview.wouldImport}
                onClick={handleUploadConfirm}
              >
                {uploadBusy ? "Uploading…" : `Import ${uploadPreview.wouldImport} Lead${uploadPreview.wouldImport === 1 ? "" : "s"}`}
              </button>
              <button type="button" disabled={uploadBusy} onClick={handleUploadCancel}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ================= CLEAN UP LEADS ================= */}
      <div className="card" style={{ marginBottom: 20 }}>
        <h4>Clean Up Leads</h4>
        <p style={{ fontSize: 13, color: "#888", marginTop: -6 }}>
          Finds and removes leads whose phone number is either tagged "Screening Completed" (from
          either outbound or inbound call history) or present on the DNC list — those numbers have
          no legitimate reason to stay eligible for auto-dial. Every removed lead is logged
          permanently for reference, not just deleted outright.
        </p>
        {cleanupError && <div className="error">{cleanupError}</div>}
        {cleanupResult && (
          <div className="success">
            Deleted {cleanupResult.deleted} lead{cleanupResult.deleted === 1 ? "" : "s"}.
          </div>
        )}

        {!cleanupPreview ? (
          <>
            <label className="comments-label">Campaign</label>
            <select value={cleanupCampaignId} onChange={(e) => setCleanupCampaignId(e.target.value)}>
              <option value="">All Campaigns</option>
              {outboundCampaigns.map((c) => (
                <option key={c.campaign_id} value={c.campaign_id}>
                  {c.campaign_name} ({c.campaign_id})
                </option>
              ))}
            </select>
            <div style={{ marginTop: 14 }}>
              <button className="button-secondary" type="button" disabled={cleanupBusy} onClick={handleCleanupCheck}>
                {cleanupBusy ? "Checking…" : "Check for Cleanup"}
              </button>
            </div>
          </>
        ) : (
          <div>
            <p>
              <strong>{cleanupPreview.totalToDelete}</strong> lead(s) qualify for removal —{" "}
              {cleanupPreview.dncCount} on the DNC list, {cleanupPreview.screeningCompletedCount} with
              Screening Completed.
            </p>
            {cleanupPreview.sample.length > 0 && (
              <table className="call-log-table">
                <thead>
                  <tr>
                    <th>Phone</th>
                    <th>Name</th>
                    <th>Campaign</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {cleanupPreview.sample.map((r, i) => (
                    <tr key={i}>
                      <td>{r.phoneNumber}</td>
                      <td>
                        {r.firstName} {r.lastName}
                      </td>
                      <td>{r.campaignId}</td>
                      <td>{r.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {cleanupPreview.totalToDelete > cleanupPreview.sample.length && (
              <p style={{ fontSize: 13, color: "#888" }}>
                …and {cleanupPreview.totalToDelete - cleanupPreview.sample.length} more, not shown.
              </p>
            )}
            <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
              <button className="button-secondary" type="button" disabled={cleanupBusy || cleanupPreview.totalToDelete === 0} onClick={handleCleanupConfirm}>
                {cleanupBusy ? "Deleting…" : `Delete ${cleanupPreview.totalToDelete} Lead(s)`}
              </button>
              <button type="button" disabled={cleanupBusy} onClick={handleCleanupCancel}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ================= DELETE LEADS BY PHONE NUMBER ================= */}
      <div className="card" style={{ marginBottom: 20 }}>
        <h4>Delete Leads by Phone Number</h4>
        <p style={{ fontSize: 13, color: "#888", marginTop: -6 }}>
          Removes every lead in the selected campaign with one of these phone numbers. Type or paste numbers, import
          a CSV/XLSX, or both. Every removed lead is logged permanently for reference. Leads on a live call are left
          alone.
        </p>
        {deleteError && <div className="error">{deleteError}</div>}
        {deleteResult && (
          <div className="success">
            Deleted {deleteResult.deleted} lead{deleteResult.deleted === 1 ? "" : "s"} from {deleteResult.campaignId}
            {deleteResult.notFoundCount > 0 ? ` (${deleteResult.notFoundCount} number(s) had no lead in this campaign)` : ""}
            {deleteResult.inCallCount > 0 ? ` (${deleteResult.inCallCount} lead(s) on a live call left alone)` : ""}.
          </div>
        )}

        {!deletePreview ? (
          <form onSubmit={handleDeleteCheck}>
            <label className="comments-label">Campaign</label>
            <select
              value={deleteCampaignId}
              onChange={(e) => {
                setDeleteCampaignId(e.target.value);
                setDeleteResult(null);
              }}
              required
            >
              <option value="">Select a campaign…</option>
              {outboundCampaigns.map((c) => (
                <option key={c.campaign_id} value={c.campaign_id}>
                  {c.campaign_name} ({c.campaign_id})
                </option>
              ))}
            </select>

            {deleteCampaignId && (
              <>
                <label className="comments-label">Phone Numbers</label>
                <textarea
                  rows={4}
                  value={deletePhoneText}
                  onChange={(e) => setDeletePhoneText(e.target.value)}
                  placeholder="One per line, or separated by commas or spaces"
                  style={{ width: "100%", boxSizing: "border-box" }}
                />

                <label className="comments-label">Or import a file (CSV or XLSX)</label>
                <input
                  key={deleteFileInputKey}
                  type="file"
                  accept=".csv,.xlsx"
                  onChange={(e) => setDeleteFile(e.target.files?.[0] || null)}
                />
                <p style={{ fontSize: 13, margin: "6px 0 0" }}>
                  Uses the phone_number column, or the first column if there isn't one.{" "}
                  <a href="/api/admin/leads/delete-template?format=xlsx">XLSX template</a>
                  {" · "}
                  <a href="/api/admin/leads/delete-template?format=csv">CSV template</a>
                </p>

                <div style={{ marginTop: 14 }}>
                  <button className="button-secondary" type="submit" disabled={deleteBusy}>
                    {deleteBusy ? "Checking…" : "Find Leads to Delete"}
                  </button>
                </div>
              </>
            )}
          </form>
        ) : (
          <div>
            {deletePreview.migrationMissing && (
              <div className="error">
                Deleting needs sql/011_add_manual_delete_reason.sql run on the database first.
              </div>
            )}
            <p>
              <strong>{deletePreview.totalToDelete}</strong> lead(s) in {deletePreview.campaignId} match{" "}
              {deletePreview.numbersEntered} phone number(s).
            </p>
            <ul style={{ fontSize: 14, marginTop: 4 }}>
              {deletePreview.notFoundCount > 0 && (
                <li>
                  {deletePreview.notFoundCount} number(s) have no lead in this campaign, e.g.{" "}
                  {deletePreview.notFoundExamples.join(", ")}
                </li>
              )}
              {deletePreview.invalidCount > 0 && (
                <li>
                  {deletePreview.invalidCount} value(s) skipped — not a 10-digit phone number, e.g.{" "}
                  {deletePreview.invalidExamples.join(", ")}
                </li>
              )}
              {deletePreview.inCallCount > 0 && (
                <li>{deletePreview.inCallCount} lead(s) on a live call right now will be left alone</li>
              )}
            </ul>
            {deletePreview.sample.length > 0 && (
              <table className="call-log-table">
                <thead>
                  <tr>
                    <th>Phone</th>
                    <th>Name</th>
                    <th>Status</th>
                    <th>List</th>
                  </tr>
                </thead>
                <tbody>
                  {deletePreview.sample.map((r, i) => (
                    <tr key={i}>
                      <td>{r.phoneNumber}</td>
                      <td>
                        {r.firstName} {r.lastName}
                      </td>
                      <td>{r.status}</td>
                      <td>{r.listId}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {deletePreview.totalToDelete > deletePreview.sample.length && (
              <p style={{ fontSize: 13, color: "#888" }}>
                …and {deletePreview.totalToDelete - deletePreview.sample.length} more, not shown.
              </p>
            )}
            <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
              <button
                className="button-secondary"
                type="button"
                disabled={deleteBusy || deletePreview.totalToDelete === 0 || deletePreview.migrationMissing}
                onClick={handleDeleteConfirm}
              >
                {deleteBusy ? "Deleting…" : `Delete ${deletePreview.totalToDelete} Lead(s)`}
              </button>
              <button type="button" disabled={deleteBusy} onClick={handleDeleteCancel}>
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ================= AUTODIAL RULES ================= */}
      <div className="card" style={{ marginBottom: 20 }}>
        <h4>Autodial Rules</h4>
        {rulesError && <div className="error">{rulesError}</div>}
        {rulesSuccess && <div className="success">{rulesSuccess}</div>}

        <label className="comments-label">Campaign</label>
        <select value={rulesCampaignId} onChange={(e) => setRulesCampaignId(e.target.value)}>
          <option value="">Select a campaign…</option>
          {outboundCampaigns.map((c) => (
            <option key={c.campaign_id} value={c.campaign_id}>
              {c.campaign_name} ({c.campaign_id})
            </option>
          ))}
        </select>

        {rulesCampaignId && (
          <form onSubmit={handleRulesSubmit} style={{ marginTop: 14 }}>
            {rulesLoading ? (
              <LoadingSpinner label="Loading current rules…" compact />
            ) : (
              <>
                <label className="comments-label">Max Calls per Number per Day</label>
                <input
                  type="number"
                  min="1"
                  max="20"
                  value={maxCallsPerNumberPerDay}
                  onChange={(e) => setMaxCallsPerNumberPerDay(e.target.value)}
                  style={{ width: 80 }}
                  required
                />
                <p style={{ fontSize: 13, color: "#888", margin: "4px 0 0" }}>
                  Counts every outbound call to the number today, whatever the outcome, and resets daily. Numbers not
                  reached (No Answer, Busy, Answering Machine, Voicemail) are redialed once all new leads have been
                  called, longest-waiting first, until they hit this limit.
                </p>

                <label className="comments-label" style={{ marginTop: 10 }}>
                  Calling Hours (America/New_York)
                </label>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input type="time" value={callingStartTime} onChange={(e) => setCallingStartTime(e.target.value)} />
                  <span>to</span>
                  <input type="time" value={callingEndTime} onChange={(e) => setCallingEndTime(e.target.value)} />
                </div>
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 8 }}>
                  {DAYS.map((d) => (
                    <label key={d.key} className="disposition-row" style={{ marginTop: 0 }}>
                      <input type="checkbox" checked={selectedDays.includes(d.key)} onChange={() => toggleDay(d.key)} />
                      {d.label}
                    </label>
                  ))}
                </div>

                <div style={{ marginTop: 14 }}>
                  <button className="button-secondary" type="submit" disabled={rulesBusy}>
                    {rulesBusy ? "Saving…" : "Save Rules"}
                  </button>
                </div>
              </>
            )}
          </form>
        )}
      </div>

      {/* ================= DNC MANAGEMENT ================= */}
      <div className="card">
        <h4>Do Not Call (DNC) List</h4>
        <p style={{ fontSize: 13, color: "#888" }}>
          {dncCount === null ? "Loading…" : `${dncCount.toLocaleString()} number(s) currently on the list.`}
          {" "}Every call disposed as "Do Not Call" is added here automatically. Numbers on this list
          are never eligible for auto-dial or manual "Dial Next Number."
        </p>
        {dncError && <div className="error">{dncError}</div>}
        {dncResult && (
          <div className="success">
            Added {dncResult.imported} number{dncResult.imported === 1 ? "" : "s"}
            {dncResult.duplicates > 0 ? ` (${dncResult.duplicates} already on the list)` : ""}
            {dncResult.skipped > 0 ? ` (${dncResult.skipped} row(s) skipped — missing phone number)` : ""}.
          </div>
        )}

        <p style={{ fontSize: 13 }}>
          <a href="/api/admin/dnc/template?format=xlsx">Download XLSX template</a>
          {" · "}
          <a href="/api/admin/dnc/template?format=csv">Download CSV template</a>
        </p>

        <form onSubmit={handleDncSubmit}>
          <label className="comments-label">DNC File (CSV or XLSX)</label>
          <input type="file" accept=".csv,.xlsx" onChange={(e) => setDncFile(e.target.files?.[0] || null)} required />
          <div style={{ marginTop: 14 }}>
            <button className="button-secondary" type="submit" disabled={dncBusy}>
              {dncBusy ? "Uploading…" : "Upload DNC List"}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}
