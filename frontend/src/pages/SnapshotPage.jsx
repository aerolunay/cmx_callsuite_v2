import { useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import Header from "../components/Header";
import HorizontalBarChart from "../components/HorizontalBarChart";
import LoadingSpinner from "../components/LoadingSpinner";
import { api } from "../api";
import { useAuth } from "../context/AuthContext";
import { formatDurationHMS } from "../utils/format";
import { dispositionLabel, inboundDispositionLabel } from "../constants/dispositions";

/*
==================================================
Reports -> Snapshot — per explicit request
==================================================
One screenshot-ready page (to send on WhatsApp) for any number of
campaigns. Every campaign gets its own block — numbers and charts are
never combined across campaigns. Date range defaults to today (Eastern).
All numbers come from GET /api/admin/reports/snapshot — see
statsService.getCampaignSnapshot for the definitions.
==================================================
*/

const REPORTS_ROLES = ["supervisor", "account_manager", "wfm", "admin"];
const SELECTION_STORAGE_KEY = "reportsSnapshotCampaigns";
const HIDE_EMPTY_STORAGE_KEY = "reportsSnapshotHideEmpty";

function todayNY() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

const fmtPct = (v) => (v === null || v === undefined ? "—" : `${v.toFixed(1)}%`);
const fmtCount = (v) => (v === null || v === undefined ? "—" : v.toLocaleString());
const fmtHours = (v) => (v === null || v === undefined ? "—" : v.toFixed(2));
const fmtSeconds = (v) => (v === null || v === undefined ? "—" : formatDurationHMS(v));
const fmtAverage = (v) => (v === null || v === undefined ? "—" : v.toFixed(1));

// Auto-detected outcomes that aren't in the agent-facing disposition lists.
const SYSTEM_OUTBOUND_LABELS = {
  MACHINE: "Answering Machine (auto-detected)",
  BUSY: "Busy (auto-detected)",
  NO_ANSWER: "No Answer",
  VOICEMAIL_STANDARD: "Voicemail (Standard)",
  CX_HUNG_UP: "Customer Hung Up",
};
const outboundLabel = (code) => SYSTEM_OUTBOUND_LABELS[code] || dispositionLabel(code);

function readStorage(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}
function writeStorage(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage unavailable — the choice just isn't remembered
  }
}

function formatDateLabel(startDate, endDate) {
  const fmt = (d) =>
    new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  return startDate === endDate ? fmt(startDate) : `${fmt(startDate)} – ${fmt(endDate)}`;
}

function Stat({ label, value, title }) {
  return (
    <div className="stats-cell" title={title}>
      <div className="stats-cell-label">{label}</div>
      <div className="stats-cell-value">{value}</div>
    </div>
  );
}

function CampaignSnapshot({ c, dateLabel }) {
  const t = c.totals;
  const hasInbound = t.inboundOffered > 0;
  const hasOutbound = t.outboundDials > 0 || t.outboundCalls > 0;
  const hasActivity = t.totalCalls > 0 || t.inboundOffered > 0 || t.outboundDials > 0;

  return (
    <div className="card snapshot-campaign">
      <div className="snapshot-campaign-head">
        <h3>{c.campaignName}</h3>
        <span className="snapshot-campaign-meta">
          {c.campaignId} · {dateLabel}
        </span>
      </div>

      {!hasActivity && !c.leads && <p style={{ color: "#888", margin: 0 }}>No calls in this range.</p>}

      {(hasActivity || c.leads) && (
        <div className="stats-grid snapshot-stats-grid">
          <Stat label="Total Calls" value={fmtCount(t.totalCalls)} />
          <Stat
            label="Total Phone Time (hrs)"
            value={fmtHours(t.phoneHours)}
            title="Talk + hold time on this campaign's calls (after-call work not included)."
          />
          {hasInbound && (
            <>
              <Stat label="Inbound Calls" value={fmtCount(t.inboundCalls)} />
              <Stat
                label="IB Answer Rate"
                value={fmtPct(t.inboundAnswerRatePct)}
                title={`${t.inboundCalls} answered of ${t.inboundOffered} offered (${t.inboundAbandoned} abandoned).`}
              />
              <Stat label="AHT Inbound" value={fmtSeconds(t.ahtInboundSeconds)} />
            </>
          )}
          {(hasOutbound || c.leads) && (
            <>
              <Stat label="Total Dialed" value={fmtCount(t.outboundDials)} />
              <Stat label="Human Answered" value={fmtCount(t.outboundConnected)} />
              <Stat
                label="OB Connect Rate"
                value={fmtPct(t.outboundConnectRatePct)}
                title="Dials answered by a person ÷ all dials (no answer, busy, machine and voicemail aren't connected)."
              />
              <Stat label="AHT Outbound" value={fmtSeconds(t.ahtOutboundSeconds)} />
            </>
          )}
          {c.leads && (
            <>
              <Stat
                label="Contact Rate"
                value={fmtPct(c.leads.contactRatePct)}
                title="Unique numbers dialed that rang ÷ unique numbers in the day's leads (same as the Leads Dashboard)."
              />
              <Stat label="Total Leads" value={fmtCount(c.leads.totalLeads)} />
              <Stat label="Remaining New" value={fmtCount(c.leads.remainingNewLeads)} />
              <Stat label="Remaining Redial" value={fmtCount(c.leads.remainingRedialLeads)} />
              <Stat label="Total Redials" value={fmtCount(c.leads.totalRedials)} />
              <Stat label="Avg Redials / Number" value={fmtAverage(c.leads.avgRedialsPerNumber)} />
            </>
          )}
        </div>
      )}

      {(c.outboundDispositions.length > 0 || c.inboundDispositions.length > 0) && (
        <div className={c.outboundDispositions.length > 0 && c.inboundDispositions.length > 0 ? "leads-dashboard-charts-grid" : ""}>
          {c.outboundDispositions.length > 0 && (
            <div className="snapshot-section">
              <h4>Outbound Dispositions — % of Total Dialed</h4>
              <HorizontalBarChart
                bars={c.outboundDispositions.map((d) => ({
                  label: outboundLabel(d.disposition),
                  value: d.count,
                  displayValue: `${d.count} (${fmtPct(d.pct)})`,
                }))}
              />
            </div>
          )}
          {c.inboundDispositions.length > 0 && (
            <div className="snapshot-section">
              <h4>Inbound Dispositions — % of Answered</h4>
              <HorizontalBarChart
                color="var(--cmx-navy)"
                bars={c.inboundDispositions.map((d) => ({
                  label: inboundDispositionLabel(d.disposition),
                  value: d.count,
                  displayValue: `${d.count} (${fmtPct(d.pct)})`,
                }))}
              />
            </div>
          )}
        </div>
      )}

      {c.agents.length > 0 && (
        <div className="snapshot-section">
          <h4>By Agent</h4>
          <table className="call-log-table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Total Calls</th>
                <th title="Talk + hold time (after-call work not included)">Phone Time (hrs)</th>
                {hasInbound && <th>Inbound</th>}
                {hasInbound && <th>AHT IB</th>}
                {hasInbound && <th>Avg IB ACW</th>}
                {hasOutbound && <th>Dialed</th>}
                {hasOutbound && <th>Human Answered</th>}
                {hasOutbound && <th>Connect Rate</th>}
                {hasOutbound && <th>AHT OB</th>}
                {hasOutbound && <th>Avg OB ACW</th>}
              </tr>
            </thead>
            <tbody>
              {c.agents.map((a) => (
                <tr key={a.vicidialUser}>
                  <td>{a.fullName}</td>
                  <td>{fmtCount(a.totalCalls)}</td>
                  <td>{fmtHours(a.phoneHours)}</td>
                  {hasInbound && <td>{fmtCount(a.inboundCalls)}</td>}
                  {hasInbound && <td>{fmtSeconds(a.ahtInboundSeconds)}</td>}
                  {hasInbound && <td>{fmtSeconds(a.avgIbAcwSeconds)}</td>}
                  {hasOutbound && <td>{fmtCount(a.outboundDials ?? 0)}</td>}
                  {hasOutbound && <td>{fmtCount(a.outboundConnected ?? 0)}</td>}
                  {hasOutbound && <td>{fmtPct(a.outboundConnectRatePct)}</td>}
                  {hasOutbound && <td>{fmtSeconds(a.ahtOutboundSeconds)}</td>}
                  {hasOutbound && <td>{fmtSeconds(a.avgObAcwSeconds)}</td>}
                </tr>
              ))}
              <tr className="snapshot-total-row">
                <td>Total</td>
                <td>{fmtCount(t.totalCalls)}</td>
                <td>{fmtHours(t.phoneHours)}</td>
                {hasInbound && <td>{fmtCount(t.inboundCalls)}</td>}
                {hasInbound && <td>{fmtSeconds(t.ahtInboundSeconds)}</td>}
                {hasInbound && <td>{fmtSeconds(t.avgIbAcwSeconds)}</td>}
                {hasOutbound && <td>{fmtCount(t.outboundDials)}</td>}
                {hasOutbound && <td>{fmtCount(t.outboundConnected)}</td>}
                {hasOutbound && <td>{fmtPct(t.outboundConnectRatePct)}</td>}
                {hasOutbound && <td>{fmtSeconds(t.ahtOutboundSeconds)}</td>}
                {hasOutbound && <td>{fmtSeconds(t.avgObAcwSeconds)}</td>}
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function SnapshotPage() {
  const { agent } = useAuth();
  const hasAccess = REPORTS_ROLES.includes(agent?.accessLevel);
  const isUnrestricted = agent?.accessLevel === "admin" || agent?.accessLevel === "wfm";

  const [campaigns, setCampaigns] = useState([]);
  const [selectedIds, setSelectedIds] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef(null);
  const [startDate, setStartDate] = useState(todayNY());
  const [endDate, setEndDate] = useState(todayNY());
  const [hideEmpty, setHideEmpty] = useState(() => readStorage(HIDE_EMPTY_STORAGE_KEY, true));

  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestIdRef = useRef(0);

  // Campaign list — remembers the last selection on this browser; first
  // visit (or nothing remembered still valid) selects every campaign.
  useEffect(() => {
    if (!hasAccess) return;
    const load = isUnrestricted ? api.getCampaigns() : api.getMyCampaigns();
    load
      .then((data) => {
        const list = data.campaigns || [];
        setCampaigns(list);
        const valid = new Set(list.map((c) => c.campaign_id));
        const saved = (readStorage(SELECTION_STORAGE_KEY, []) || []).filter((id) => valid.has(id));
        setSelectedIds(saved.length > 0 ? saved : list.map((c) => c.campaign_id));
      })
      .catch((err) => setError(err.message));
  }, [hasAccess, isUnrestricted]);

  useEffect(() => {
    function handleClickOutside(e) {
      if (pickerRef.current && !pickerRef.current.contains(e.target)) setPickerOpen(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (!hasAccess || !startDate || !endDate) return;
    if (selectedIds.length === 0) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: clear the results when nothing is selected.
      setSnapshot(null);
      return;
    }
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError("");
    api
      .getSnapshotReport(startDate, endDate, selectedIds)
      .then((data) => {
        if (requestId === requestIdRef.current) setSnapshot(data.snapshot);
      })
      .catch((err) => {
        if (requestId === requestIdRef.current) setError(err.message);
      })
      .finally(() => {
        if (requestId === requestIdRef.current) setLoading(false);
      });
  }, [hasAccess, selectedIds, startDate, endDate]);

  if (agent && !hasAccess) return <Navigate to="/" replace />;

  function updateSelection(ids) {
    setSelectedIds(ids);
    writeStorage(SELECTION_STORAGE_KEY, ids);
  }
  function toggleCampaign(id) {
    updateSelection(selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id]);
  }
  const allSelected = campaigns.length > 0 && selectedIds.length === campaigns.length;
  const pickerLabel =
    campaigns.length === 0
      ? "No campaigns"
      : allSelected
        ? `All Campaigns (${campaigns.length})`
        : selectedIds.length === 0
          ? "No campaigns selected"
          : `${selectedIds.length} of ${campaigns.length} campaigns`;

  const dateLabel = formatDateLabel(startDate, endDate);
  const shown = (snapshot?.campaigns || []).filter(
    (c) => !hideEmpty || c.totals.totalCalls > 0 || c.totals.inboundOffered > 0 || c.totals.outboundDials > 0
  );
  const hiddenCount = (snapshot?.campaigns.length || 0) - shown.length;

  return (
    <>
      <Header />
      <div className="page-content page-content-wide">
        <div className="snapshot-title-row">
          <h2 style={{ margin: 0 }}>
            <Link to="/reports" className="snapshot-breadcrumb">
              Reports
            </Link>{" "}
            › Snapshot
          </h2>
        </div>

        <div className="card" style={{ marginBottom: 20, display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-end" }}>
          <div>
            <label className="comments-label">Start Date</label>
            <input type="date" value={startDate} max={endDate} onChange={(e) => setStartDate(e.target.value)} />
          </div>
          <div>
            <label className="comments-label">End Date</label>
            <input type="date" value={endDate} min={startDate} onChange={(e) => setEndDate(e.target.value)} />
          </div>
          <div className="leads-dashboard-campaign-picker" ref={pickerRef}>
            <label className="comments-label">Campaigns</label>
            <button type="button" className="leads-dashboard-campaign-picker-toggle" onClick={() => setPickerOpen((v) => !v)}>
              {pickerLabel} {pickerOpen ? "▾" : "▸"}
            </button>
            {pickerOpen && (
              <div className="leads-dashboard-campaign-picker-panel">
                <label>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={() => updateSelection(allSelected ? [] : campaigns.map((c) => c.campaign_id))}
                  />
                  <strong>Select All Campaigns</strong>
                </label>
                <hr />
                {campaigns.map((c) => (
                  <label key={c.campaign_id}>
                    <input type="checkbox" checked={selectedIds.includes(c.campaign_id)} onChange={() => toggleCampaign(c.campaign_id)} />
                    {c.campaign_name} ({c.campaign_id})
                  </label>
                ))}
              </div>
            )}
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, paddingBottom: 8 }}>
            <input
              type="checkbox"
              checked={hideEmpty}
              onChange={(e) => {
                setHideEmpty(e.target.checked);
                writeStorage(HIDE_EMPTY_STORAGE_KEY, e.target.checked);
              }}
            />
            Hide campaigns with no calls
          </label>
        </div>

        {error && <div className="error">{error}</div>}
        {selectedIds.length === 0 && campaigns.length > 0 && <p>Select one or more campaigns.</p>}
        {loading && <LoadingSpinner label="Loading snapshot…" />}

        {!loading && snapshot && (
          <>
            <p className="snapshot-subtitle">
              Snapshot for <strong>{dateLabel}</strong> · {shown.length} campaign{shown.length === 1 ? "" : "s"}
              {hiddenCount > 0 && ` (${hiddenCount} with no calls hidden)`} · as of{" "}
              {new Date().toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })} ET
            </p>
            {shown.length === 0 && <p>No calls in this range for the selected campaigns.</p>}
            {shown.map((c) => (
              <CampaignSnapshot key={c.campaignId ?? "unassigned"} c={c} dateLabel={dateLabel} />
            ))}
          </>
        )}
      </div>
    </>
  );
}
