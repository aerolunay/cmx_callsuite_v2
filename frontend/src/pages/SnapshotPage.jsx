import { useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import Header from "../components/Header";
import HorizontalBarChart from "../components/HorizontalBarChart";
import LoadingSpinner from "../components/LoadingSpinner";
import { useAuth } from "../context/AuthContext";
import {
  fmtAverage,
  fmtCount,
  fmtHours,
  fmtPct,
  fmtSeconds,
  inboundDispositionLabel,
  nowEtLabel,
  outboundLabel,
  useSnapshotData,
} from "../utils/snapshot";

/*
==================================================
Reports -> Snapshot — per explicit request
==================================================
One screenshot-ready page (to send on WhatsApp) for any number of
campaigns. Every campaign gets its own block — numbers and charts are
never combined across campaigns. Date range defaults to today (Eastern).
Data, filters and formatting are shared with the phone version
(MobileSnapshotPage.jsx, /m/snapshot) through utils/snapshot.js.
==================================================
*/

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
  const d = useSnapshotData(agent);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef(null);

  useEffect(() => {
    function handleClickOutside(e) {
      if (pickerRef.current && !pickerRef.current.contains(e.target)) setPickerOpen(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  if (agent && !d.hasAccess) return <Navigate to="/" replace />;

  const pickerLabel =
    d.campaigns.length === 0
      ? "No campaigns"
      : d.allSelected
        ? `All Campaigns (${d.campaigns.length})`
        : d.selectedIds.length === 0
          ? "No campaigns selected"
          : `${d.selectedIds.length} of ${d.campaigns.length} campaigns`;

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
          <Link to="/m/snapshot" className="reports-snapshot-link">
            Mobile view
          </Link>
        </div>

        <div className="card" style={{ marginBottom: 20, display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-end" }}>
          <div>
            <label className="comments-label">Start Date</label>
            <input type="date" value={d.startDate} max={d.endDate} onChange={(e) => d.setStartDate(e.target.value)} />
          </div>
          <div>
            <label className="comments-label">End Date</label>
            <input type="date" value={d.endDate} min={d.startDate} onChange={(e) => d.setEndDate(e.target.value)} />
          </div>
          <div className="leads-dashboard-campaign-picker" ref={pickerRef}>
            <label className="comments-label">Campaigns</label>
            <button type="button" className="leads-dashboard-campaign-picker-toggle" onClick={() => setPickerOpen((v) => !v)}>
              {pickerLabel} {pickerOpen ? "▾" : "▸"}
            </button>
            {pickerOpen && (
              <div className="leads-dashboard-campaign-picker-panel">
                <label>
                  <input type="checkbox" checked={d.allSelected} onChange={d.selectAll} />
                  <strong>Select All Campaigns</strong>
                </label>
                <hr />
                {d.campaigns.map((c) => (
                  <label key={c.campaign_id}>
                    <input type="checkbox" checked={d.selectedIds.includes(c.campaign_id)} onChange={() => d.toggleCampaign(c.campaign_id)} />
                    {c.campaign_name} ({c.campaign_id})
                  </label>
                ))}
              </div>
            )}
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, paddingBottom: 8 }}>
            <input type="checkbox" checked={d.hideEmpty} onChange={(e) => d.setHideEmpty(e.target.checked)} />
            Hide campaigns with no calls
          </label>
        </div>

        {d.error && <div className="error">{d.error}</div>}
        {d.selectedIds.length === 0 && d.campaigns.length > 0 && <p>Select one or more campaigns.</p>}
        {d.loading && <LoadingSpinner label="Loading snapshot…" />}

        {!d.loading && d.snapshot && (
          <>
            <p className="snapshot-subtitle">
              Snapshot for <strong>{d.dateLabel}</strong> · {d.shown.length} campaign{d.shown.length === 1 ? "" : "s"}
              {d.hiddenCount > 0 && ` (${d.hiddenCount} with no calls hidden)`} · as of {nowEtLabel(d.loadedAt)}
            </p>
            {d.shown.length === 0 && <p>No calls in this range for the selected campaigns.</p>}
            {d.shown.map((c) => (
              <CampaignSnapshot key={c.campaignId ?? "unassigned"} c={c} dateLabel={d.dateLabel} />
            ))}
          </>
        )}
      </div>
    </>
  );
}
