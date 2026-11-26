import { useState } from "react";
import { Link, Navigate } from "react-router-dom";
import HorizontalBarChart from "../components/HorizontalBarChart";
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
Snapshot — phone version (/m/snapshot), per explicit request
==================================================
The same numbers as Reports -> Snapshot (SnapshotPage.jsx), laid out
for a phone: no desktop menu, filters in a collapsible panel, one
campaign per card stacked in a single column, agents as small cards
instead of a wide table. Can be added to the home screen like an app.
Data and filters are shared through utils/snapshot.js.
==================================================
*/

function Kpi({ label, value, hint }) {
  return (
    <div className="msnap-kpi">
      <div className="msnap-kpi-label">{label}</div>
      <div className="msnap-kpi-value">{value}</div>
      {hint && <div className="msnap-kpi-hint">{hint}</div>}
    </div>
  );
}

function AgentCard({ a, hasInbound, hasOutbound }) {
  return (
    <div className="msnap-agent">
      <div className="msnap-agent-head">
        <span className="msnap-agent-name">{a.fullName}</span>
        <span className="msnap-agent-hours">{fmtHours(a.phoneHours)} h</span>
      </div>
      <div className="msnap-agent-stats">
        <span>
          Calls <b>{fmtCount(a.totalCalls)}</b>
        </span>
        {hasInbound && (
          <>
            <span>
              IB <b>{fmtCount(a.inboundCalls)}</b>
            </span>
            <span>
              AHT IB <b>{fmtSeconds(a.ahtInboundSeconds)}</b>
            </span>
          </>
        )}
        {hasOutbound && (
          <>
            <span>
              Dialed <b>{fmtCount(a.outboundDials ?? 0)}</b>
            </span>
            <span>
              Answered <b>{fmtCount(a.outboundConnected ?? 0)}</b>
            </span>
            <span>
              Connect <b>{fmtPct(a.outboundConnectRatePct)}</b>
            </span>
            <span>
              AHT OB <b>{fmtSeconds(a.ahtOutboundSeconds)}</b>
            </span>
          </>
        )}
      </div>
    </div>
  );
}

function CampaignCard({ c }) {
  const t = c.totals;
  const hasInbound = t.inboundOffered > 0;
  const hasOutbound = t.outboundDials > 0 || t.outboundCalls > 0;
  const hasActivity = t.totalCalls > 0 || hasInbound || t.outboundDials > 0;

  return (
    <section className="msnap-card">
      <h2 className="msnap-card-title">{c.campaignName}</h2>
      <div className="msnap-card-sub">{c.campaignId}</div>

      {!hasActivity && !c.leads ? (
        <p className="msnap-empty">No calls in this range.</p>
      ) : (
        <div className="msnap-kpis">
          <Kpi label="Total Calls" value={fmtCount(t.totalCalls)} />
          <Kpi label="Phone Time" value={`${fmtHours(t.phoneHours)} h`} />
          {hasInbound && (
            <>
              <Kpi label="Inbound" value={fmtCount(t.inboundCalls)} />
              <Kpi label="IB Answer Rate" value={fmtPct(t.inboundAnswerRatePct)} hint={`${t.inboundAbandoned} abandoned`} />
            </>
          )}
          {(hasOutbound || c.leads) && (
            <>
              <Kpi label="Dialed" value={fmtCount(t.outboundDials)} />
              <Kpi label="OB Connect Rate" value={fmtPct(t.outboundConnectRatePct)} hint={`${fmtCount(t.outboundConnected)} answered`} />
            </>
          )}
          {hasInbound && <Kpi label="AHT Inbound" value={fmtSeconds(t.ahtInboundSeconds)} />}
          {hasOutbound && <Kpi label="AHT Outbound" value={fmtSeconds(t.ahtOutboundSeconds)} />}
          {c.leads && (
            <>
              <Kpi label="Contact Rate" value={fmtPct(c.leads.contactRatePct)} />
              <Kpi label="Total Leads" value={fmtCount(c.leads.totalLeads)} />
              <Kpi label="Remaining New" value={fmtCount(c.leads.remainingNewLeads)} />
              <Kpi label="Remaining Redial" value={fmtCount(c.leads.remainingRedialLeads)} />
              <Kpi label="Total Redials" value={fmtCount(c.leads.totalRedials)} />
              <Kpi label="Avg Redials / No." value={fmtAverage(c.leads.avgRedialsPerNumber)} />
            </>
          )}
        </div>
      )}

      {c.outboundDispositions.length > 0 && (
        <div className="msnap-section">
          <h3>Outbound Dispositions</h3>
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
        <div className="msnap-section">
          <h3>Inbound Dispositions</h3>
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

      {c.agents.length > 0 && (
        <div className="msnap-section">
          <h3>By Agent</h3>
          {c.agents.map((a) => (
            <AgentCard key={a.vicidialUser} a={a} hasInbound={hasInbound} hasOutbound={hasOutbound} />
          ))}
        </div>
      )}
    </section>
  );
}

export default function MobileSnapshotPage() {
  const { agent } = useAuth();
  const d = useSnapshotData(agent);
  const [filtersOpen, setFiltersOpen] = useState(false);

  if (agent && !d.hasAccess) return <Navigate to="/" replace />;

  const campaignSummary = d.allSelected
    ? "All campaigns"
    : `${d.selectedIds.length} of ${d.campaigns.length} campaigns`;

  return (
    <div className="msnap">
      <header className="msnap-top">
        <div className="msnap-top-row">
          <div>
            <div className="msnap-title">Snapshot</div>
            <div className="msnap-sub">
              {d.dateLabel}
              {d.loadedAt && ` · as of ${nowEtLabel(d.loadedAt)}`}
            </div>
          </div>
          <div className="msnap-top-actions">
            <button type="button" className="msnap-btn" onClick={d.reload} disabled={d.loading} aria-label="Refresh">
              {d.loading ? "…" : "↻"}
            </button>
            <button type="button" className="msnap-btn" onClick={() => setFiltersOpen((v) => !v)} aria-expanded={filtersOpen}>
              Filters
            </button>
          </div>
        </div>

        {filtersOpen && (
          <div className="msnap-filters">
            <div className="msnap-dates">
              <label>
                From
                <input type="date" value={d.startDate} max={d.endDate} onChange={(e) => d.setStartDate(e.target.value)} />
              </label>
              <label>
                To
                <input type="date" value={d.endDate} min={d.startDate} onChange={(e) => d.setEndDate(e.target.value)} />
              </label>
            </div>
            <label className="msnap-check">
              <input type="checkbox" checked={d.hideEmpty} onChange={(e) => d.setHideEmpty(e.target.checked)} />
              Hide campaigns with no calls
            </label>
            <div className="msnap-campaigns-head">Campaigns · {campaignSummary}</div>
            <label className="msnap-check">
              <input type="checkbox" checked={d.allSelected} onChange={d.selectAll} />
              <strong>Select all</strong>
            </label>
            <div className="msnap-campaign-list">
              {d.campaigns.map((c) => (
                <label key={c.campaign_id} className="msnap-check">
                  <input type="checkbox" checked={d.selectedIds.includes(c.campaign_id)} onChange={() => d.toggleCampaign(c.campaign_id)} />
                  {c.campaign_name}
                </label>
              ))}
            </div>
            <button type="button" className="msnap-btn msnap-btn-primary" onClick={() => setFiltersOpen(false)}>
              Done
            </button>
          </div>
        )}
      </header>

      <main className="msnap-body">
        {d.error && <div className="error">{d.error}</div>}
        {d.selectedIds.length === 0 && d.campaigns.length > 0 && <p className="msnap-empty">Select one or more campaigns in Filters.</p>}
        {d.loading && !d.snapshot && <p className="msnap-empty">Loading…</p>}
        {d.snapshot && (
          <>
            <p className="msnap-count">
              {d.shown.length} campaign{d.shown.length === 1 ? "" : "s"}
              {d.hiddenCount > 0 && ` · ${d.hiddenCount} with no calls hidden`}
            </p>
            {d.shown.length === 0 && <p className="msnap-empty">No calls in this range for the selected campaigns.</p>}
            {d.shown.map((c) => (
              <CampaignCard key={c.campaignId ?? "unassigned"} c={c} />
            ))}
          </>
        )}
        <div className="msnap-foot">
          <Link to="/reports/snapshot">Full Snapshot</Link>
        </div>
      </main>
    </div>
  );
}
