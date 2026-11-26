"use strict";

const { DateTime } = require("luxon");
const db = require("../config/db");
const { LEAD_PHONE, LEAD_ELIGIBILITY_SQL, REDIAL_PENDING_SQL, INBOUND_CLOSED_OUT_DISPOSITIONS } = require("./leadEligibility");

/*
==================================================
EST/EDT DAY BOUNDARY — SELF-CALIBRATING
==================================================
See earlier comments in project history for why this doesn't trust
that NOW()/CURRENT_TIMESTAMP on this MySQL server is in any particular
timezone — computes "today" in America/New_York in Node (DST-aware,
via Luxon), then shifts by a live-measured offset between MySQL's own
NOW() and UTC_TIMESTAMP() at query time, so it self-corrects regardless
of what timezone the MySQL server actually thinks it's in.
==================================================
*/
async function getEasternDayBoundsForServerClock() {
  const todayNY = DateTime.now().setZone("America/New_York").toISODate();
  return getEasternRangeBoundsForServerClock(todayNY, todayNY);
}

/*
==================================================
getEasternRangeBoundsForServerClock — Phase 8 addition
==================================================
Same self-calibrating technique as getEasternDayBoundsForServerClock
above (which now just calls this with today's date on both ends), but
generalized to an arbitrary [startDate, endDate] range for the Reports
feature's date-range filter. startDate/endDate are "yyyy-MM-dd"
strings, interpreted as calendar days in America/New_York — start of
startDate through end of endDate, inclusive.
==================================================
*/
async function getEasternRangeBoundsForServerClock(startDate, endDate) {
  const startNY = DateTime.fromISO(startDate, { zone: "America/New_York" }).startOf("day");
  const endNY = DateTime.fromISO(endDate, { zone: "America/New_York" }).endOf("day");

  if (!startNY.isValid || !endNY.isValid) {
    throw new Error("Invalid startDate/endDate — expected yyyy-MM-dd.");
  }

  const [rows] = await db.execute(
    `SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) AS offset_seconds`
  );
  const offsetSeconds = rows[0].offset_seconds;

  const start = startNY.toUTC().plus({ seconds: offsetSeconds }).toFormat("yyyy-MM-dd HH:mm:ss");
  const end = endNY.toUTC().plus({ seconds: offsetSeconds }).toFormat("yyyy-MM-dd HH:mm:ss");

  return { start, end };
}

/*
==================================================
getVoicemailDashboardWindowForServerClock — NEW, per explicit request
==================================================
Powers the Live Status Dashboard's Voicemails card specifically (see
voicemailRoutes.js's GET /voicemails?window=dashboard) — NOT the
standalone VoicemailsPage.jsx, which keeps its own explicit
startDate/endDate filter and its original "no filter = show
everything" default completely untouched.

Window: 5 PM of the PREVIOUS Eastern calendar day, through right now.
"Previous day" is anchored to TODAY's calendar date minus one — a
FIXED point that doesn't itself drift as the current time passes 5 PM
today; it only advances once the calendar date actually rolls over
into tomorrow. This means the window keeps growing all day (checked at
9 AM, it's "since 5 PM yesterday"; checked at 11 PM the same day, it's
STILL "since 5 PM yesterday," now a ~30-hour window) rather than
resetting at some other point — the intent, per the request, is that
an after-hours voicemail from last evening stays visible on the
dashboard all the way through the current day, not just until midnight.

No explicit upper bound is returned — end is simply "right now," same
convention as every other place in this app where an omitted upper
bound already means "up to the current moment" (see voicemailRoutes.js
itself, which never applies an end-date filter at all when endDate
isn't given).

Same self-calibrating server-clock-offset technique as
getEasternRangeBoundsForServerClock above — not duplicated logic by
coincidence, deliberately mirrors it so this stays consistent with
every other date-boundary calculation in this app if the server's own
clock/timezone setup ever changes.
==================================================
*/
async function getVoicemailDashboardWindowForServerClock() {
  const nowNY = DateTime.now().setZone("America/New_York");
  const startNY = nowNY.minus({ days: 1 }).set({ hour: 17, minute: 0, second: 0, millisecond: 0 });

  const [rows] = await db.execute(
    `SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) AS offset_seconds`
  );
  const offsetSeconds = rows[0].offset_seconds;

  const start = startNY.toUTC().plus({ seconds: offsetSeconds }).toFormat("yyyy-MM-dd HH:mm:ss");
  const end = nowNY.toUTC().plus({ seconds: offsetSeconds }).toFormat("yyyy-MM-dd HH:mm:ss");

  return { start, end };
}

/*
==================================================
computeDirectionStats — the ONE shared calculation
==================================================
Used by getTodayStats, getTodayStatsAggregate, AND getReportingSummary
— previously three separate, INCONSISTENT implementations existed,
which is exactly why DialerPage's AHT (1:59) and the Live Status
Dashboard's AHT (1:43) disagreed for the same underlying data. Retired
the old "AVG(call_started_at to call_ended_at)" definition entirely —
that measured the whole call span (queue wait + ring + talk + hold,
but NOT ACW, since that happens after hangup) — in favor of this one,
confirmed-correct definition: Average Call/Hold/ACW Time, each summed
PER CALL FIRST (so a call held/unheld multiple times counts as one
call's worth of hold time, not several partial segments), then divided
by Total Calls — not by "however many calls happened to have that
specific segment type," which silently excludes zero-hold/zero-ACW
calls from the denominator and inflates the average.

appUserId/agentUser are optional — pass both to scope to one specific
agent (getTodayStats), or omit both for every agent (getTodayStatsAggregate,
getReportingSummary).
==================================================
*/
async function computeDirectionStats({ direction, campaignId, appUserId, agentUser, start, end }) {
  const table = direction === "inbound" ? "inbound_call_log" : "dialer_call_log";

  const countParams = [start, end];
  let countFilter = "";
  if (campaignId) {
    countFilter += " AND campaign_id = ?";
    countParams.push(campaignId);
  }
  if (agentUser) {
    countFilter += " AND agent_user = ?";
    countParams.push(agentUser);
  }
  const [[countRow]] = await db.execute(
    `SELECT COUNT(*) AS n FROM cmx_dialer.${table} WHERE call_started_at BETWEEN ? AND ? ${countFilter}`,
    countParams
  );
  const totalCalls = countRow.n;

  const segParams = [direction, start, end];
  let segFilter = "";
  if (campaignId) {
    segFilter += " AND related_campaign_id = ?";
    segParams.push(campaignId);
  }
  if (appUserId) {
    segFilter += " AND app_user_id = ?";
    segParams.push(appUserId);
  }
  const [segRows] = await db.execute(
    `
      SELECT related_call_id, status, SUM(duration_seconds) AS seg_seconds
      FROM cmx_dialer.agent_status_log
      WHERE related_call_direction = ?
        AND status IN ('IN_CALL', 'ON_HOLD', 'AFTER_CALL_WORK')
        AND ended_at IS NOT NULL
        AND related_call_id IS NOT NULL
        AND started_at BETWEEN ? AND ?
        ${segFilter}
      GROUP BY related_call_id, status
    `,
    segParams
  );

  const perCall = new Map();
  for (const r of segRows) {
    // REAL BUG FIXED HERE: mysql2 returns SUM() results as STRINGS (to
    // avoid precision loss on large aggregates) — accumulating with
    // "+=" against a raw driver value did STRING CONCATENATION instead
    // of addition (e.g. two calls' totals "83"/"84" became the literal
    // text "0083084", not the sum 167). Coercing explicitly the moment
    // this value is first read, so every downstream +/reduce is
    // guaranteed real arithmetic.
    const segSeconds = Number(r.seg_seconds) || 0;
    const entry = perCall.get(r.related_call_id) || { call: 0, hold: 0, acw: 0 };
    if (r.status === "IN_CALL") entry.call += segSeconds;
    else if (r.status === "ON_HOLD") entry.hold += segSeconds;
    else if (r.status === "AFTER_CALL_WORK") entry.acw += segSeconds;
    perCall.set(r.related_call_id, entry);
  }

  const calls = Array.from(perCall.values());
  const totalCallSeconds = calls.reduce((s, c) => s + c.call, 0);
  const totalHoldSeconds = calls.reduce((s, c) => s + c.hold, 0);
  const totalAcwSeconds = calls.reduce((s, c) => s + c.acw, 0);

  const avgCallSeconds = totalCalls > 0 ? totalCallSeconds / totalCalls : null;
  const avgHoldSeconds = totalCalls > 0 ? totalHoldSeconds / totalCalls : null;
  const avgAcwSeconds = totalCalls > 0 ? totalAcwSeconds / totalCalls : null;
  const ahtSeconds =
    avgCallSeconds !== null || avgHoldSeconds !== null || avgAcwSeconds !== null
      ? (avgCallSeconds || 0) + (avgHoldSeconds || 0) + (avgAcwSeconds || 0)
      : null;

  return {
    totalCalls,
    totalCallSeconds,
    totalHoldSeconds,
    totalAcwSeconds,
    avgCallSeconds,
    avgHoldSeconds,
    avgAcwSeconds,
    ahtSeconds,
  };
}

/*
==================================================
computeDirectionStatsGrouped — Phase 8 addition
==================================================
Same underlying definitions as computeDirectionStats (per-call
segment sums, then averaged over Total Calls — NOT over however many
calls happened to have that segment type), but grouped by
campaign+agent in ONE pass instead of one query per agent — needed for
the Reports page's campaign-level-down-to-agent-level breakdown
without an N+1 query per agent.

Returns raw grouped rows; getCampaignAgentBreakdown below is
responsible for resolving agent_user (vicidial username, always
present on the call-log tables) against app_users to attach a
app_user_id/full_name, and for merging inbound+outbound together.
==================================================
*/
async function computeDirectionStatsGrouped({ direction, campaignId, campaignIds, start, end }) {
  const table = direction === "inbound" ? "inbound_call_log" : "dialer_call_log";

  // campaignIds (array) takes priority over the older singular
  // campaignId — added to support "All (My Campaigns)" for scoped
  // roles on the Reports page (an IN-list of their real assignments,
  // never the full system-wide list) alongside the pre-existing
  // "exactly one campaign" and "no filter at all" cases. See
  // accessControlService.js's resolveCampaignScope for where this
  // array actually comes from.
  const countParams = [start, end];
  let countFilter = "";
  if (campaignIds && campaignIds.length > 0) {
    countFilter += ` AND campaign_id IN (${campaignIds.map(() => "?").join(",")})`;
    countParams.push(...campaignIds);
  } else if (campaignId) {
    countFilter += " AND campaign_id = ?";
    countParams.push(campaignId);
  }
  const [countRows] = await db.execute(
    `
      SELECT campaign_id, agent_user, COUNT(*) AS n
      FROM cmx_dialer.${table}
      WHERE call_started_at BETWEEN ? AND ? ${countFilter}
      GROUP BY campaign_id, agent_user
    `,
    countParams
  );

  const segParams = [direction, start, end];
  let segFilter = "";
  if (campaignIds && campaignIds.length > 0) {
    segFilter += ` AND related_campaign_id IN (${campaignIds.map(() => "?").join(",")})`;
    segParams.push(...campaignIds);
  } else if (campaignId) {
    segFilter += " AND related_campaign_id = ?";
    segParams.push(campaignId);
  }
  const [segRows] = await db.execute(
    `
      SELECT related_campaign_id, app_user_id, related_call_id, status, SUM(duration_seconds) AS seg_seconds
      FROM cmx_dialer.agent_status_log
      WHERE related_call_direction = ?
        AND status IN ('IN_CALL', 'ON_HOLD', 'AFTER_CALL_WORK')
        AND ended_at IS NOT NULL
        AND related_call_id IS NOT NULL
        AND started_at BETWEEN ? AND ?
        ${segFilter}
      GROUP BY related_call_id, related_campaign_id, app_user_id, status
    `,
    segParams
  );

  // Per-call totals first (same reasoning as computeDirectionStats: a
  // call held/unheld multiple times must count as ONE call's worth of
  // hold time), tagged with which campaign+agent that call belongs to.
  const perCall = new Map();
  for (const r of segRows) {
    const segSeconds = Number(r.seg_seconds) || 0; // mysql2 SUM() string-coercion, same fix as above
    const entry =
      perCall.get(r.related_call_id) ||
      { campaignId: r.related_campaign_id, appUserId: r.app_user_id, call: 0, hold: 0, acw: 0 };
    if (r.status === "IN_CALL") entry.call += segSeconds;
    else if (r.status === "ON_HOLD") entry.hold += segSeconds;
    else if (r.status === "AFTER_CALL_WORK") entry.acw += segSeconds;
    perCall.set(r.related_call_id, entry);
  }

  // Now aggregate per-call totals up to campaign+agent buckets.
  const byAgent = new Map(); // key: `${campaignId}||${appUserId}`
  for (const entry of perCall.values()) {
    const key = `${entry.campaignId}||${entry.appUserId}`;
    const agg =
      byAgent.get(key) ||
      { campaignId: entry.campaignId, appUserId: entry.appUserId, callSeconds: 0, holdSeconds: 0, acwSeconds: 0 };
    agg.callSeconds += entry.call;
    agg.holdSeconds += entry.hold;
    agg.acwSeconds += entry.acw;
    byAgent.set(key, agg);
  }

  return { countRows, byAgent };
}

/*
==================================================
getCampaignAgentBreakdown — Reports page (Phase 8)
==================================================
Campaign-level-down-to-agent-level breakdown of the SAME call/agent
metrics computeDirectionStats already defines, over an arbitrary
[startDate, endDate] range instead of always "today", optionally
scoped to one campaign.

Grouping key is the agent's VICIDIAL USERNAME (agent_user), not
app_user_id — dialer_call_log/inbound_call_log only ever store the
username (never app_user_id), so that's the one identifier guaranteed
present on every call row. app_user_id (needed to attribute
agent_status_log's hold/ACW segments) is resolved from app_users by
that username; a call row whose agent_user has no matching app_users
row (e.g. a deleted/renamed account) still gets its own bucket keyed
by username, rather than silently merging with another such row under
a shared "null" key.
==================================================
*/
async function getCampaignAgentBreakdown({ startDate, endDate, campaignId, campaignIds }) {
  const { start, end } = await getEasternRangeBoundsForServerClock(startDate, endDate);

  const [inbound, outbound, [agentRows], [campaignRows]] = await Promise.all([
    computeDirectionStatsGrouped({ direction: "inbound", campaignId, campaignIds, start, end }),
    computeDirectionStatsGrouped({ direction: "outbound", campaignId, campaignIds, start, end }),
    db.execute(`SELECT app_user_id, vicidial_user, full_name FROM cmx_dialer.app_users WHERE vicidial_user IS NOT NULL`),
    db.execute(`SELECT campaign_id, campaign_name FROM vicidial_campaigns`),
  ]);

  const agentByUsername = new Map(agentRows.map((a) => [a.vicidial_user, a]));
  const agentByAppUserId = new Map(agentRows.map((a) => [a.app_user_id, a]));
  const campaignNameById = new Map(campaignRows.map((c) => [c.campaign_id, c.campaign_name]));

  // key: `${campaignId}||${vicidialUser}` — see comment above for why
  // vicidialUser (not app_user_id) is the grouping identity.
  const merged = new Map();

  function bucketFor(campId, vicidialUser, appUserId) {
    const key = `${campId}||${vicidialUser}`;
    let entry = merged.get(key);
    if (!entry) {
      entry = {
        campaignId: campId,
        vicidialUser,
        appUserId: appUserId ?? null,
        fullName: (appUserId != null && agentByAppUserId.get(appUserId)?.full_name) || vicidialUser,
        inbound: { totalCalls: 0, callSeconds: 0, holdSeconds: 0, acwSeconds: 0 },
        outbound: { totalCalls: 0, callSeconds: 0, holdSeconds: 0, acwSeconds: 0 },
      };
      merged.set(key, entry);
    } else if (entry.appUserId == null && appUserId != null) {
      entry.appUserId = appUserId;
      entry.fullName = agentByAppUserId.get(appUserId)?.full_name || entry.fullName;
    }
    return entry;
  }

  function applyCounts(rows, direction) {
    for (const row of rows) {
      const agentInfo = agentByUsername.get(row.agent_user);
      const entry = bucketFor(row.campaign_id, row.agent_user, agentInfo?.app_user_id);
      entry[direction].totalCalls += row.n;
    }
  }
  applyCounts(inbound.countRows, "inbound");
  applyCounts(outbound.countRows, "outbound");

  function applySegments(byAgent, direction) {
    for (const agg of byAgent.values()) {
      const agentInfo = agentByAppUserId.get(agg.appUserId);
      // Segments with no resolvable app_user_id (deleted account) or
      // no attributable campaign can't be placed in any bucket keyed
      // by username+campaign — skip rather than guess. This only
      // affects the hold/ACW seconds for that edge case; the call
      // COUNT itself (from applyCounts above, keyed by the guaranteed
      // agent_user string) is never affected.
      if (!agentInfo) continue;
      const entry = bucketFor(agg.campaignId, agentInfo.vicidial_user, agentInfo.app_user_id);
      entry[direction].callSeconds += agg.callSeconds;
      entry[direction].holdSeconds += agg.holdSeconds;
      entry[direction].acwSeconds += agg.acwSeconds;
    }
  }
  applySegments(inbound.byAgent, "inbound");
  applySegments(outbound.byAgent, "outbound");

  // Same average/AHT formula as computeDirectionStats: sum/Total Calls
  // for that direction, not sum/count-of-segments.
  function directionSummary(d) {
    const avgCallSeconds = d.totalCalls > 0 ? d.callSeconds / d.totalCalls : null;
    const avgHoldSeconds = d.totalCalls > 0 ? d.holdSeconds / d.totalCalls : null;
    const avgAcwSeconds = d.totalCalls > 0 ? d.acwSeconds / d.totalCalls : null;
    const ahtSeconds = d.totalCalls > 0 ? (avgCallSeconds || 0) + (avgHoldSeconds || 0) + (avgAcwSeconds || 0) : null;
    return { totalCalls: d.totalCalls, avgCallSeconds, avgHoldSeconds, avgAcwSeconds, ahtSeconds };
  }

  function agentRow(entry) {
    const ib = directionSummary(entry.inbound);
    const ob = directionSummary(entry.outbound);
    return {
      appUserId: entry.appUserId,
      fullName: entry.fullName,
      vicidialUser: entry.vicidialUser,
      totalCalls: ib.totalCalls + ob.totalCalls,
      totalInbound: ib.totalCalls,
      totalOutbound: ob.totalCalls,
      ahtInboundSeconds: ib.ahtSeconds !== null ? Math.round(ib.ahtSeconds) : null,
      ahtOutboundSeconds: ob.ahtSeconds !== null ? Math.round(ob.ahtSeconds) : null,
      avgIbHoldSeconds: ib.avgHoldSeconds !== null ? Math.round(ib.avgHoldSeconds) : null,
      avgObHoldSeconds: ob.avgHoldSeconds !== null ? Math.round(ob.avgHoldSeconds) : null,
      avgIbAcwSeconds: ib.avgAcwSeconds !== null ? Math.round(ib.avgAcwSeconds) : null,
      avgObAcwSeconds: ob.avgAcwSeconds !== null ? Math.round(ob.avgAcwSeconds) : null,
      // Total time on the phone (talk + hold, no ACW) — used by the
      // Snapshot report (getCampaignSnapshot).
      ibPhoneSeconds: Math.round(entry.inbound.callSeconds + entry.inbound.holdSeconds),
      obPhoneSeconds: Math.round(entry.outbound.callSeconds + entry.outbound.holdSeconds),
    };
  }

  // Roll agent rows up into campaigns, and roll campaigns up into a
  // grand total — by adding raw seconds/counts at each level BEFORE
  // dividing (never averaging averages), so a campaign's AHT is the
  // true campaign-wide figure, not the mean of its agents' individual
  // AHTs.
  const campaignBuckets = new Map(); // campaignId -> { inbound, outbound, agents: [] }
  for (const entry of merged.values()) {
    const campId = entry.campaignId;
    let bucket = campaignBuckets.get(campId);
    if (!bucket) {
      bucket = {
        campaignId: campId,
        campaignName: campId != null ? campaignNameById.get(campId) || campId : "Unassigned",
        inbound: { totalCalls: 0, callSeconds: 0, holdSeconds: 0, acwSeconds: 0 },
        outbound: { totalCalls: 0, callSeconds: 0, holdSeconds: 0, acwSeconds: 0 },
        agentEntries: [],
      };
      campaignBuckets.set(campId, bucket);
    }
    for (const dir of ["inbound", "outbound"]) {
      bucket[dir].totalCalls += entry[dir].totalCalls;
      bucket[dir].callSeconds += entry[dir].callSeconds;
      bucket[dir].holdSeconds += entry[dir].holdSeconds;
      bucket[dir].acwSeconds += entry[dir].acwSeconds;
    }
    bucket.agentEntries.push(entry);
  }

  const grandTotal = {
    inbound: { totalCalls: 0, callSeconds: 0, holdSeconds: 0, acwSeconds: 0 },
    outbound: { totalCalls: 0, callSeconds: 0, holdSeconds: 0, acwSeconds: 0 },
  };

  const campaigns = Array.from(campaignBuckets.values())
    .map((bucket) => {
      for (const dir of ["inbound", "outbound"]) {
        grandTotal[dir].totalCalls += bucket[dir].totalCalls;
        grandTotal[dir].callSeconds += bucket[dir].callSeconds;
        grandTotal[dir].holdSeconds += bucket[dir].holdSeconds;
        grandTotal[dir].acwSeconds += bucket[dir].acwSeconds;
      }
      return {
        campaignId: bucket.campaignId,
        campaignName: bucket.campaignName,
        totals: agentRow({
          appUserId: null,
          fullName: null,
          vicidialUser: null,
          inbound: bucket.inbound,
          outbound: bucket.outbound,
        }),
        agents: bucket.agentEntries
          .map(agentRow)
          .sort((a, b) => b.totalCalls - a.totalCalls || (a.fullName || "").localeCompare(b.fullName || "")),
      };
    })
    .sort((a, b) => (a.campaignName || "").localeCompare(b.campaignName || ""));

  const grandTotals = agentRow({
    appUserId: null,
    fullName: null,
    vicidialUser: null,
    inbound: grandTotal.inbound,
    outbound: grandTotal.outbound,
  });

  return { startDate, endDate, campaigns, grandTotals };
}

/*
==================================================
LEADS CALLING DASHBOARD — NEW, per explicit request
==================================================
Powers a new dashboard, scoped to OUTBOUND campaigns that actually
have leads uploaded (see getLeadsCampaignsWithLeads below, and
leadRoutes.js for how leads get uploaded in the first place — this is
a read-only companion to that feature, not a new upload path).

Metrics, exactly as specified:
  - Contact Rate  = unique numbers dialed and rang (any outcome but Busy)
    in range / unique numbers in the day's workload (the Total Leads set)
    — per explicit request, so redials and duplicate lead rows never skew
    it. Someone answering is Connect Rate.
  - Total Leads   = Remaining New Leads + Remaining for Redial + leads
    already dialed in range (each lead once) — for today, the day's
    workload as of the start of the day (see the lead query below)
  - Connect Rate  = Total Calls Answered By A Human / Total Dialed
  - Remaining New Leads = never dialed and still callable
  - Remaining for Redial = not reached yet (No Answer / Machine / Busy)
    and its number still under today's per-number call limit
  - Per-agent aggregated table

DEFINITIONS — flagged explicitly since these are business-rule
ASSUMPTIONS, not something the request spelled out at the disposition
level. Adjust NON_HUMAN_DISPOSITIONS below if the business defines
"a human answered" differently (e.g. treating WRONG_NUMBER as a
non-contact):
  - The Remaining counts are LIVE snapshots
    (as of right now), not bounded by the dashboard's date filter —
    a lead uploaded last month and never called is still "remaining"
    today regardless of what date range is selected. This matches how
    dialer_call_log's getNextLead() logic already treats
    vicidial_list.status itself as the one source of truth for
    "still eligible to dial", not a date-scoped concept.
  - "Total Dialed" = one row in cmx_dialer.dialer_call_log per dial
    attempt in the selected date range — exactly the same definition
    computeDirectionStats already uses for outbound totalCalls, so
    this dashboard's numbers agree with Reports/Live Dashboard rather
    than inventing a second, inconsistent count (the exact class of
    bug already found and fixed once for AHT — see
    computeDirectionStats's own header comment).
  - "Answered by a human" = every dialer_call_log row in range whose
    disposition is NOT one of the auto/manually-confirmed non-human
    outcomes below. Everything else (CALL_ENDED, CX_HUNG_UP,
    NOT_INTERESTED, DO_NOT_CALL, CALLBACK, SCREENING_COMPLETED,
    NOT_ELIGIBLE, XFER_CONF, WRONG_NUMBER, ...) implies a live person
    was reached at some point during the call.
==================================================
*/
const NON_HUMAN_DISPOSITIONS = ["MACHINE", "BUSY", "NO_ANSWER", "VOICEMAIL", "VOICEMAIL_STANDARD", "VOICEMAIL_CARRIER_FILTER"];

// Remaining Leads = never-attempted leads the dialer will actually still
// call — same rules as getNextLead (leadEligibility.js), so a lead the
// dialer skips (duplicate of a reached number, re-upload superseded by a
// newer copy, DNC, closed out) doesn't sit in this count forever.
const REMAINING_LEADS_SQL = `SUM(CASE WHEN l.status = 'NEW'${LEAD_ELIGIBILITY_SQL} THEN 1 ELSE 0 END)`;

function pct(numerator, denominator) {
  return denominator > 0 ? (numerator / denominator) * 100 : null;
}

/*
getLeadsCampaignsWithLeads(scopeCampaignIds) — powers the dashboard's
campaign picker. Only OUTBOUND campaigns (cmx_dialer.campaign_settings
.campaign_type = 'OUTBOUND' — same flag campaignRoutes.js's own
?type=OUTBOUND filter uses) that have at least one lead actually
uploaded (an INNER JOIN down to a non-empty vicidial_list, not just an
existing-but-empty vicidial_lists row from a past upload). Optionally
restricted to scopeCampaignIds (the caller's own real assignments, for
every role except admin/wfm — enforced by the ROUTE, not here; this
function trusts whatever list it's given).
*/
async function getLeadsCampaignsWithLeads(scopeCampaignIds) {
  const params = [];
  let scopeFilter = "";
  if (scopeCampaignIds && scopeCampaignIds.length > 0) {
    scopeFilter = ` AND c.campaign_id IN (${scopeCampaignIds.map(() => "?").join(",")})`;
    params.push(...scopeCampaignIds);
  }

  const [rows] = await db.execute(
    `
      SELECT
        c.campaign_id AS campaignId,
        c.campaign_name AS campaignName,
        COUNT(l.lead_id) AS totalLeads,
        ${REMAINING_LEADS_SQL} AS remainingLeads
      FROM vicidial_campaigns c
      JOIN cmx_dialer.campaign_settings s ON s.campaign_id = c.campaign_id AND s.campaign_type = 'OUTBOUND'
      JOIN vicidial_lists vlt ON vlt.campaign_id = c.campaign_id
      JOIN vicidial_list l ON l.list_id = vlt.list_id
      WHERE c.active = 'Y' ${scopeFilter}
      GROUP BY c.campaign_id, c.campaign_name
      HAVING COUNT(l.lead_id) > 0
      ORDER BY c.campaign_name ASC
    `,
    params
  );

  return rows.map((r) => ({
    campaignId: r.campaignId,
    campaignName: r.campaignName,
    totalLeads: Number(r.totalLeads) || 0,
    remainingLeads: Number(r.remainingLeads) || 0,
  }));
}

/*
getLeadsCallingDashboard({ startDate, endDate, campaignIds }) —
campaignIds is REQUIRED and must be non-empty (the route resolves
"select all outbound campaigns" down to a real list before calling
this, via accessControlService.resolveCampaignScopeMulti — this
function never treats "no campaignIds" as "everything", to avoid
silently including campaigns without leads, or campaigns outside a
scoped role's assignments, if this were ever called incorrectly).

Returns per-campaign rows (for the cards/charts), a grand-total row,
and a single per-agent aggregated table across every selected campaign
combined — exactly the three pieces asked for, in one round trip.
*/
async function getLeadsCallingDashboard({ startDate, endDate, campaignIds }) {
  if (!campaignIds || campaignIds.length === 0) {
    return {
      startDate,
      endDate,
      campaigns: [],
      grandTotals: { totalLeads: 0, remainingNewLeads: 0, remainingRedialLeads: 0, remainingLeads: 0, totalDialed: 0, humanAnswered: 0, leadsDialed: 0, resolvedViaInbound: 0, totalRedials: 0, numbersRedialed: 0, avgRedialsPerNumber: null, totalNumbers: 0, contactedNumbers: 0, contactRatePct: null, connectRatePct: null, dispositionBreakdown: [] },
      agents: [],
    };
  }

  const { start, end } = await getEasternRangeBoundsForServerClock(startDate, endDate);
  const campaignInClause = campaignIds.map(() => "?").join(",");

  // Lead workload, per explicit request — one pass over every lead, each
  // flagged as:
  //   - a Remaining New Lead (never dialed, still callable),
  //   - Remaining for Redial (not reached yet — No Answer / Machine /
  //     Busy — and still due another attempt), and/or
  //   - dialed in the selected range.
  // Total Leads = leads that are any of those, counted once. For today
  // that's exactly "New Leads + Leads to be Redialed" as of the start of
  // the day: as leads get dialed they move from remaining to dialed, so
  // the total holds steady through the day and starts over the next
  // morning from whatever is left — nothing is deleted. Leads the dialer
  // will never call again (reached, closed out, DNC) drop out entirely.
  // Remaining counts are live snapshots, not bounded by the date range.
  const { start: todayStart } = await getEasternDayBoundsForServerClock(); // for the daily per-number call limit in REDIAL_PENDING_SQL (two ?s)
  const [leadRows] = await db.execute(
    `
      SELECT
        campaignId,
        SUM(isNew) AS remainingNewLeads,
        SUM(isRedial) AS remainingRedialLeads,
        SUM(dialedInRange = 1 AND closedViaInbound = 0) AS leadsDialed,
        SUM(isNew = 1 OR isRedial = 1 OR (dialedInRange = 1 AND closedViaInbound = 0)) AS totalLeads,
        COUNT(DISTINCT CASE WHEN resolvedViaInbound = 1 THEN phoneNumber END) AS resolvedViaInbound,
        -- Contact Rate, per explicit request: unique numbers in the day's
        -- workload (same set as Total Leads) that were dialed and rang in
        -- range, over unique numbers in that workload. (Someone answering
        -- is Connect Rate, not this.)
        COUNT(DISTINCT CASE WHEN isNew = 1 OR isRedial = 1 OR (dialedInRange = 1 AND closedViaInbound = 0) THEN phoneNumber END) AS totalNumbers,
        COUNT(DISTINCT CASE WHEN dialedInRange = 1 AND closedViaInbound = 0 AND contactedInRange = 1 THEN phoneNumber END) AS contactedNumbers
      FROM (
        SELECT
          vlt.campaign_id AS campaignId,
          CASE WHEN l.status = 'NEW'${LEAD_ELIGIBILITY_SQL} THEN 1 ELSE 0 END AS isNew,
          CASE WHEN ${REDIAL_PENDING_SQL} THEN 1 ELSE 0 END AS isRedial,
          dlr.lead_id IS NOT NULL AS dialedInRange,
          -- Per explicit request — the lead's number was closed out on an
          -- INBOUND call in range (the person called in and was screened,
          -- helped, ...). The dialer never calls these, so they're not in
          -- Remaining/Total; shown as their own count instead, once per
          -- number.
          icr.phone IS NOT NULL AS resolvedViaInbound,
          -- Closed out on an inbound call at ANY time — removed from Total
          -- and Leads Dialed even if it was dialed earlier in range (it
          -- already can't be New or Redial: NUMBER_BLOCKS_SQL excludes it).
          ica.phone IS NOT NULL AS closedViaInbound,
          -- Contacted, per explicit request = dialed AND rang: any call to
          -- this number in range on this campaign except Busy (a busy line
          -- never rings). Judged by outcome, not ring_seconds — that's 0
          -- for answered calls and most No Answers. Matched by number, so
          -- a callback or manual dial to it counts too.
          hcr.phone IS NOT NULL AS contactedInRange,
          l.phone_number AS phoneNumber
        FROM vicidial_lists vlt
        JOIN vicidial_list l ON l.list_id = vlt.list_id
        LEFT JOIN cmx_dialer.campaign_autodial_rules r ON r.campaign_id = vlt.campaign_id
        -- REAL PERFORMANCE FIX — each lookup below is built ONCE as a small
        -- set and joined, instead of a subquery re-scanning the call logs
        -- for every lead (that made this query take 10-40s). Numbers are
        -- compared on their last 10 digits on both sides (a few older leads
        -- are stored as "1" + 10).
        LEFT JOIN (
          SELECT DISTINCT lead_id, campaign_id FROM cmx_dialer.dialer_call_log
          WHERE call_started_at BETWEEN ? AND ? AND lead_id > 0
        ) dlr ON dlr.lead_id = l.lead_id AND dlr.campaign_id = vlt.campaign_id
        -- Per explicit request (campaign scope, leadEligibility.js) — only an
        -- inbound call logged to the lead's own campaign closes it out.
        LEFT JOIN (
          SELECT DISTINCT RIGHT(caller_id_number, 10) AS phone, campaign_id FROM cmx_dialer.inbound_call_log
          WHERE disposition IN ${INBOUND_CLOSED_OUT_DISPOSITIONS} AND call_started_at BETWEEN ? AND ?
        ) icr ON icr.phone = RIGHT(${LEAD_PHONE}, 10) AND icr.campaign_id = CONVERT(vlt.campaign_id USING latin1)
        LEFT JOIN (
          SELECT DISTINCT RIGHT(caller_id_number, 10) AS phone, campaign_id FROM cmx_dialer.inbound_call_log
          WHERE disposition IN ${INBOUND_CLOSED_OUT_DISPOSITIONS}
        ) ica ON ica.phone = RIGHT(${LEAD_PHONE}, 10) AND ica.campaign_id = CONVERT(vlt.campaign_id USING latin1)
        LEFT JOIN (
          SELECT DISTINCT RIGHT(phone_number, 10) AS phone, campaign_id FROM cmx_dialer.dialer_call_log
          WHERE call_started_at BETWEEN ? AND ? AND disposition <> 'BUSY'
        ) hcr ON hcr.phone = RIGHT(${LEAD_PHONE}, 10) AND hcr.campaign_id = vlt.campaign_id
        WHERE vlt.campaign_id IN (${campaignInClause})
      ) perLead
      GROUP BY campaignId
    `,
    // isRedial's two todayStarts (SELECT list), then the joined lookups in order.
    [todayStart, todayStart, start, end, start, end, start, end, ...campaignIds]
  );

  // Dial attempts + human-answered, grouped by campaign+agent, in range.
  const nonHumanPlaceholders = NON_HUMAN_DISPOSITIONS.map(() => "?").join(",");
  const [dialRows] = await db.execute(
    `
      SELECT
        campaign_id AS campaignId,
        agent_user AS agentUser,
        COUNT(*) AS totalDialed,
        SUM(CASE WHEN disposition NOT IN (${nonHumanPlaceholders}) THEN 1 ELSE 0 END) AS humanAnswered
      FROM cmx_dialer.dialer_call_log
      WHERE call_started_at BETWEEN ? AND ? AND campaign_id IN (${campaignInClause})
      GROUP BY campaign_id, agent_user
    `,
    [...NON_HUMAN_DISPOSITIONS, start, end, ...campaignIds]
  );

  // Redials, per explicit request — a call in range to a number that had
  // already been called before (any earlier call, any campaign, including
  // earlier the same day). Average Redial Attempts per Number divides by
  // how many different numbers got at least one of those redials.
  const [redialRows] = await db.execute(
    `
      SELECT c.campaign_id AS campaignId, COUNT(*) AS totalRedials, COUNT(DISTINCT c.phone_number) AS numbersRedialed
      FROM cmx_dialer.dialer_call_log c
      WHERE c.call_started_at BETWEEN ? AND ? AND c.campaign_id IN (${campaignInClause})
        AND EXISTS (
          SELECT 1 FROM cmx_dialer.dialer_call_log p
          WHERE p.phone_number = c.phone_number AND p.call_started_at < c.call_started_at
        )
      GROUP BY c.campaign_id
    `,
    [start, end, ...campaignIds]
  );
  const redialsByCampaign = new Map(
    redialRows.map((r) => [r.campaignId, { totalRedials: Number(r.totalRedials) || 0, numbersRedialed: Number(r.numbersRedialed) || 0 }])
  );

  // Disposition breakdown — NEW, per explicit request ("% per
  // disposition"). Grouped by campaign+disposition in one pass so both
  // the per-campaign and grand-total breakdowns below come from the
  // exact same counts as totalDialed above (no separate, potentially
  // disagreeing query) — same "sum raw counts once, derive every view
  // from that" principle as the rest of this function.
  const [dispositionRows] = await db.execute(
    `
      SELECT campaign_id AS campaignId, disposition, COUNT(*) AS n
      FROM cmx_dialer.dialer_call_log
      WHERE call_started_at BETWEEN ? AND ? AND campaign_id IN (${campaignInClause})
      GROUP BY campaign_id, disposition
    `,
    [start, end, ...campaignIds]
  );

  const [campaignNameRows] = await db.execute(
    `SELECT campaign_id, campaign_name FROM vicidial_campaigns WHERE campaign_id IN (${campaignInClause})`,
    campaignIds
  );
  const [agentRows] = await db.execute(
    `SELECT app_user_id, vicidial_user, full_name FROM cmx_dialer.app_users WHERE vicidial_user IS NOT NULL`
  );

  const campaignNameById = new Map(campaignNameRows.map((c) => [c.campaign_id, c.campaign_name]));
  const agentByUsername = new Map(agentRows.map((a) => [a.vicidial_user, a]));

  // dispositionCountsByCampaign: campaignId -> { disposition -> count }
  // dispositionCountsOverall: disposition -> count (summed across every
  // selected campaign, for the grand-total breakdown).
  const dispositionCountsByCampaign = new Map();
  const dispositionCountsOverall = new Map();
  for (const row of dispositionRows) {
    const n = Number(row.n) || 0;
    const perCampaign = dispositionCountsByCampaign.get(row.campaignId) || new Map();
    perCampaign.set(row.disposition, (perCampaign.get(row.disposition) || 0) + n);
    dispositionCountsByCampaign.set(row.campaignId, perCampaign);
    dispositionCountsOverall.set(row.disposition, (dispositionCountsOverall.get(row.disposition) || 0) + n);
  }

  function breakdownFromCounts(countsMap, totalDialedForBreakdown) {
    return Array.from(countsMap.entries())
      .map(([disposition, count]) => ({
        disposition,
        count,
        pct: pct(count, totalDialedForBreakdown),
      }))
      .sort((a, b) => b.count - a.count);
  }


  // --- Per-campaign rows ---
  // mysql2 returns SUM() as strings — Number() each, same fix as computeDirectionStats.
  const EMPTY_LEADS = {
    totalLeads: 0,
    remainingNewLeads: 0,
    remainingRedialLeads: 0,
    leadsDialed: 0,
    resolvedViaInbound: 0,
    totalNumbers: 0,
    contactedNumbers: 0,
  };
  const leadsByCampaign = new Map(
    leadRows.map((r) => [
      r.campaignId,
      {
        totalLeads: Number(r.totalLeads) || 0,
        remainingNewLeads: Number(r.remainingNewLeads) || 0,
        remainingRedialLeads: Number(r.remainingRedialLeads) || 0,
        leadsDialed: Number(r.leadsDialed) || 0,
        resolvedViaInbound: Number(r.resolvedViaInbound) || 0,
        totalNumbers: Number(r.totalNumbers) || 0,
        contactedNumbers: Number(r.contactedNumbers) || 0,
      },
    ])
  );

  const dialTotalsByCampaign = new Map(); // campaignId -> { totalDialed, humanAnswered }
  for (const row of dialRows) {
    const entry = dialTotalsByCampaign.get(row.campaignId) || { totalDialed: 0, humanAnswered: 0 };
    entry.totalDialed += row.totalDialed;
    entry.humanAnswered += Number(row.humanAnswered) || 0; // mysql2 SUM() string-coercion, same fix as computeDirectionStats
    dialTotalsByCampaign.set(row.campaignId, entry);
  }

  const campaigns = campaignIds
    .map((campaignId) => {
      const leads = leadsByCampaign.get(campaignId) || EMPTY_LEADS;
      const redials = redialsByCampaign.get(campaignId) || { totalRedials: 0, numbersRedialed: 0 };
      const dial = dialTotalsByCampaign.get(campaignId) || { totalDialed: 0, humanAnswered: 0 };
      return {
        campaignId,
        campaignName: campaignNameById.get(campaignId) || campaignId,
        totalLeads: leads.totalLeads,
        remainingNewLeads: leads.remainingNewLeads,
        remainingRedialLeads: leads.remainingRedialLeads,
        remainingLeads: leads.remainingNewLeads + leads.remainingRedialLeads,
        totalDialed: dial.totalDialed,
        humanAnswered: dial.humanAnswered,
        leadsDialed: leads.leadsDialed,
        resolvedViaInbound: leads.resolvedViaInbound,
        totalRedials: redials.totalRedials,
        numbersRedialed: redials.numbersRedialed,
        avgRedialsPerNumber: redials.numbersRedialed > 0 ? redials.totalRedials / redials.numbersRedialed : null,
        totalNumbers: leads.totalNumbers,
        contactedNumbers: leads.contactedNumbers,
        contactRatePct: pct(leads.contactedNumbers, leads.totalNumbers),
        connectRatePct: pct(dial.humanAnswered, dial.totalDialed),
        // % per disposition, per explicit request — each disposition's
        // share of THIS campaign's own totalDialed in range.
        dispositionBreakdown: breakdownFromCounts(
          dispositionCountsByCampaign.get(campaignId) || new Map(),
          dial.totalDialed
        ),
      };
    })
    .sort((a, b) => a.campaignName.localeCompare(b.campaignName));

  // --- Grand totals — sum raw counts first, THEN divide (never
  // averaging per-campaign percentages), same principle
  // getCampaignAgentBreakdown already applies for AHT. ---
  const grandTotals = campaigns.reduce(
    (acc, c) => {
      acc.totalLeads += c.totalLeads;
      acc.remainingNewLeads += c.remainingNewLeads;
      acc.remainingRedialLeads += c.remainingRedialLeads;
      acc.remainingLeads += c.remainingLeads;
      acc.totalDialed += c.totalDialed;
      acc.humanAnswered += c.humanAnswered;
      acc.leadsDialed += c.leadsDialed;
      acc.totalNumbers += c.totalNumbers;
      acc.contactedNumbers += c.contactedNumbers;
      acc.resolvedViaInbound += c.resolvedViaInbound;
      acc.totalRedials += c.totalRedials;
      acc.numbersRedialed += c.numbersRedialed;
      return acc;
    },
    { totalLeads: 0, remainingNewLeads: 0, remainingRedialLeads: 0, remainingLeads: 0, totalDialed: 0, humanAnswered: 0, leadsDialed: 0, resolvedViaInbound: 0, totalRedials: 0, numbersRedialed: 0, totalNumbers: 0, contactedNumbers: 0 }
  );
  grandTotals.avgRedialsPerNumber =
    grandTotals.numbersRedialed > 0 ? grandTotals.totalRedials / grandTotals.numbersRedialed : null;
  grandTotals.contactRatePct = pct(grandTotals.contactedNumbers, grandTotals.totalNumbers);
  grandTotals.connectRatePct = pct(grandTotals.humanAnswered, grandTotals.totalDialed);
  // % per disposition, per explicit request — each disposition's
  // share of Total Dialed across EVERY selected campaign combined.
  grandTotals.dispositionBreakdown = breakdownFromCounts(dispositionCountsOverall, grandTotals.totalDialed);

  // --- Per-agent table — aggregated ACROSS every selected campaign,
  // one row per agent (per explicit request: "a table showing
  // aggregated values per agent", not broken back out per campaign). ---
  const byAgent = new Map(); // vicidialUser -> { totalDialed, humanAnswered }
  for (const row of dialRows) {
    const entry = byAgent.get(row.agentUser) || { totalDialed: 0, humanAnswered: 0 };
    entry.totalDialed += row.totalDialed;
    entry.humanAnswered += Number(row.humanAnswered) || 0;
    byAgent.set(row.agentUser, entry);
  }

  const agents = Array.from(byAgent.entries())
    .map(([vicidialUser, totals]) => {
      const agentInfo = agentByUsername.get(vicidialUser);
      return {
        vicidialUser,
        appUserId: agentInfo?.app_user_id ?? null,
        fullName: agentInfo?.full_name || vicidialUser,
        totalDialed: totals.totalDialed,
        humanAnswered: totals.humanAnswered,
        connectRatePct: pct(totals.humanAnswered, totals.totalDialed),
      };
    })
    .sort((a, b) => b.totalDialed - a.totalDialed || a.fullName.localeCompare(b.fullName));

  return { startDate, endDate, campaigns, grandTotals, agents };
}

/*
==================================================
getTodayStats
==================================================
Scoped to one specific agent + campaign. Now just a thin wrapper
around computeDirectionStats — see that function's comment for why
this replaced the old, inconsistent-with-the-dashboard formula.
==================================================
*/
async function getTodayStats(appUserId, agentUser, campaignId) {
  const { start, end } = await getEasternDayBoundsForServerClock();

  const [inbound, outbound] = await Promise.all([
    computeDirectionStats({ direction: "inbound", campaignId, appUserId, agentUser, start, end }),
    computeDirectionStats({ direction: "outbound", campaignId, appUserId, agentUser, start, end }),
  ]);

  return {
    totalCalls: inbound.totalCalls + outbound.totalCalls,
    totalInbound: inbound.totalCalls,
    totalOutbound: outbound.totalCalls,
    ahtInboundSeconds: inbound.ahtSeconds !== null ? Math.round(inbound.ahtSeconds) : null,
    ahtOutboundSeconds: outbound.ahtSeconds !== null ? Math.round(outbound.ahtSeconds) : null,
    avgIbAcwSeconds: inbound.avgAcwSeconds !== null ? Math.round(inbound.avgAcwSeconds) : null,
    avgObAcwSeconds: outbound.avgAcwSeconds !== null ? Math.round(outbound.avgAcwSeconds) : null,
    avgIbHoldSeconds: inbound.avgHoldSeconds !== null ? Math.round(inbound.avgHoldSeconds) : null,
    avgObHoldSeconds: outbound.avgHoldSeconds !== null ? Math.round(outbound.avgHoldSeconds) : null,
  };
}

/*
==================================================
getTodayStatsAggregate
==================================================
Same as getTodayStats, but across EVERY agent — no appUserId/agentUser
filter passed to computeDirectionStats at all. campaignId is optional
("All Campaigns" = no filter, not "no campaign has any calls").
==================================================
*/
async function getTodayStatsAggregate(campaignId) {
  const { start, end } = await getEasternDayBoundsForServerClock();

  const [inbound, outbound] = await Promise.all([
    computeDirectionStats({ direction: "inbound", campaignId, start, end }),
    computeDirectionStats({ direction: "outbound", campaignId, start, end }),
  ]);

  return {
    totalCalls: inbound.totalCalls + outbound.totalCalls,
    totalInbound: inbound.totalCalls,
    totalOutbound: outbound.totalCalls,
    ahtInboundSeconds: inbound.ahtSeconds !== null ? Math.round(inbound.ahtSeconds) : null,
    ahtOutboundSeconds: outbound.ahtSeconds !== null ? Math.round(outbound.ahtSeconds) : null,
    avgIbAcwSeconds: inbound.avgAcwSeconds !== null ? Math.round(inbound.avgAcwSeconds) : null,
    avgObAcwSeconds: outbound.avgAcwSeconds !== null ? Math.round(outbound.avgAcwSeconds) : null,
    avgIbHoldSeconds: inbound.avgHoldSeconds !== null ? Math.round(inbound.avgHoldSeconds) : null,
    avgObHoldSeconds: outbound.avgHoldSeconds !== null ? Math.round(outbound.avgHoldSeconds) : null,
  };
}

/*
==================================================
getReportingSummary
==================================================
Powers the Inbound/Outbound KPI summary cards on the Live Status
Dashboard. Now reuses the SAME computeDirectionStats helper as
getTodayStats(Aggregate) above — guaranteeing Average Call/Hold/ACW
Time and AHT can never drift out of sync with what DialerPage shows
for the same data ever again, since there's only one implementation.

Occupancy and Service Level are INBOUND-only concepts (standard
call-center queue metrics) — outbound's section is deliberately
simpler, matching what was actually asked for.

Service Level = calls answered within 20s ÷ (Total Calls + Total
Abandoned), using the REAL, persisted inbound_call_log.wait_seconds
column (computed once, at the moment the agent connects — see
inboundCallService.js's ConfbridgeJoin handler) rather than a
re-derived join. Average Wait Time uses the same column.

Ready/Not Ready are NOT direction-specific (an agent is just generally
available or not — there's no "available for inbound only" concept in
this system), so both KPI sections show the SAME Ready/Not-Ready
numbers, scoped by campaign ASSIGNMENT (agent_campaign_assignments) —
matching how live-status's own campaign filter already works for
statuses with no call to tag — rather than by call direction, which
doesn't apply to them at all.
==================================================
*/
async function getReportingSummary(campaignId) {
  const { start, end } = await getEasternDayBoundsForServerClock();

  async function readyNotReadyStats() {
    const params = [start, end];
    let assignmentFilter = "";
    if (campaignId) {
      assignmentFilter = `
        AND app_user_id IN (
          SELECT app_user_id FROM cmx_dialer.agent_campaign_assignments
          WHERE campaign_id = ? AND active = 1
        )
      `;
      params.push(campaignId);
    }

    const [rows] = await db.execute(
      `
        SELECT status, SUM(duration_seconds) AS total_seconds, COUNT(*) AS n
        FROM cmx_dialer.agent_status_log
        WHERE status IN ('READY', 'NOT_READY')
          AND ended_at IS NOT NULL
          AND started_at BETWEEN ? AND ?
          ${assignmentFilter}
        GROUP BY status
      `,
      params
    );

    const byStatus = {};
    for (const r of rows) byStatus[r.status] = r;

    // Same coercion fix as computeDirectionStats — SUM() comes back as
    // a string from mysql2.
    const readyTotal = Number(byStatus.READY?.total_seconds) || 0;
    const readyN = byStatus.READY?.n || 0;
    const notReadyTotal = Number(byStatus.NOT_READY?.total_seconds) || 0;
    const notReadyN = byStatus.NOT_READY?.n || 0;

    return {
      avgReadySeconds: readyN ? readyTotal / readyN : null,
      avgNotReadySeconds: notReadyN ? notReadyTotal / notReadyN : null,
      totalReadySeconds: readyTotal,
    };
  }

  async function totalAbandonedCount() {
    const params = [start, end];
    let campaignFilter = "";
    if (campaignId) {
      campaignFilter = "AND campaign_id = ?";
      params.push(campaignId);
    }
    const [[row]] = await db.execute(
      `SELECT COUNT(*) AS n FROM cmx_dialer.abandoned_call_log WHERE call_started_at BETWEEN ? AND ? ${campaignFilter}`,
      params
    );
    return row.n;
  }

  /*
  ==================================================
  waitTimeStats
  ==================================================
  Reads directly from inbound_call_log.wait_seconds — a real,
  persisted value computed once at the exact moment the agent
  connects (see inboundCallService.js's ConfbridgeJoin handler), not
  re-derived from a MIN(started_at) join every time this report runs.
  Powers both "Average Wait Time" and Service Level's answered-
  within-20s count.
  ==================================================
  */
  async function waitTimeStats() {
    const params = [start, end];
    let campaignFilter = "";
    if (campaignId) {
      campaignFilter = "AND campaign_id = ?";
      params.push(campaignId);
    }

    const [rows] = await db.execute(
      `
        SELECT wait_seconds
        FROM cmx_dialer.inbound_call_log
        WHERE call_started_at BETWEEN ? AND ?
          AND wait_seconds IS NOT NULL
          ${campaignFilter}
      `,
      params
    );

    const waitSeconds = rows.map((r) => Number(r.wait_seconds) || 0);
    const answeredWithin20s = waitSeconds.filter((s) => s < 20).length;
    const avgWaitSeconds = waitSeconds.length
      ? waitSeconds.reduce((s, v) => s + v, 0) / waitSeconds.length
      : null;

    return { answeredWithin20s, avgWaitSeconds };
  }

  const [inbound, outbound, readyNotReady, totalAbandoned, waitStats] = await Promise.all([
    computeDirectionStats({ direction: "inbound", campaignId, start, end }),
    computeDirectionStats({ direction: "outbound", campaignId, start, end }),
    readyNotReadyStats(),
    totalAbandonedCount(),
    waitTimeStats(),
  ]);

  const occupancyNumerator = inbound.totalCallSeconds + inbound.totalHoldSeconds + inbound.totalAcwSeconds;
  const occupancyDenominator = occupancyNumerator + readyNotReady.totalReadySeconds;
  const occupancyPct = occupancyDenominator > 0 ? (occupancyNumerator / occupancyDenominator) * 100 : null;

  // Service Level = calls answered within 20s ÷ (Total Calls + Total
  // Abandoned) — exactly as specified.
  const serviceLevelDenominator = inbound.totalCalls + totalAbandoned;
  const serviceLevelPct =
    serviceLevelDenominator > 0 ? (waitStats.answeredWithin20s / serviceLevelDenominator) * 100 : null;

  return {
    inbound: {
      totalCalls: inbound.totalCalls,
      totalAbandoned,
      avgCallSeconds: inbound.avgCallSeconds,
      avgHoldSeconds: inbound.avgHoldSeconds,
      avgAcwSeconds: inbound.avgAcwSeconds,
      ahtSeconds: inbound.ahtSeconds,
      avgWaitSeconds: waitStats.avgWaitSeconds,
      avgReadySeconds: readyNotReady.avgReadySeconds,
      avgNotReadySeconds: readyNotReady.avgNotReadySeconds,
      occupancyPct,
      serviceLevelPct,
    },
    outbound: {
      totalCalls: outbound.totalCalls,
      avgCallSeconds: outbound.avgCallSeconds,
      avgHoldSeconds: outbound.avgHoldSeconds,
      avgAcwSeconds: outbound.avgAcwSeconds,
    },
  };
}

/*
==================================================
getLeadsConnectTrends — NEW, for the Leads Calling Dashboard
==================================================
Powers the dashboard's "Connect Trends" section: answered vs answering
machine vs no answer, per day and per hour of day, so the business can
see which weekdays (and whether weekends) connect best.

Same Human Answered definition as getLeadsCallingDashboard (human =
not in NON_HUMAN_DISPOSITIONS), but per explicit request only dials to
LEADS count: REGULAR calls with a lead_id. Callbacks (call_type
'CALLBACK') are excluded, since a callback is a call the customer asked
for and would inflate the answer rate of whichever day it landed on, and
so are manual dials to a typed-in number (lead_id 0) — e.g. CMXHTAOB's
dials are all manual, so it shows no data. So Dials here can be lower
than the Total Dialed card above it. The non-human side is split:
  - machine   = MACHINE + every VOICEMAIL* code
  - noAnswer  = NO_ANSWER
  - busy      = BUSY

Days/hours are DATE()/HOUR() of call_started_at, i.e. the MySQL
server's own clock. That's Eastern on this server (system_time_zone
EDT/EST, confirmed 2026-10-26) — if the server ever moves off Eastern,
these buckets shift with it while the [start, end] range itself stays
correct (it's computed via getEasternRangeBoundsForServerClock).

Day-of-week and weekday/weekend rollups are left to the frontend — they
are plain sums of these daily rows.
==================================================
*/
// Per explicit request — Connect Trends looks at every OUTBOUND campaign
// (campaign_settings.campaign_type), with or without leads left and
// active or not, so finished campaigns' history still counts. Blended
// campaigns are not included. scopeCampaignIds: null = all, else only these.
async function getConnectTrendsCampaigns(scopeCampaignIds) {
  const params = [];
  let scopeFilter = "";
  if (scopeCampaignIds && scopeCampaignIds.length > 0) {
    scopeFilter = ` AND s.campaign_id IN (${scopeCampaignIds.map(() => "?").join(",")})`;
    params.push(...scopeCampaignIds);
  }
  const [rows] = await db.execute(
    `
      SELECT s.campaign_id AS campaignId, COALESCE(c.campaign_name, s.campaign_id) AS campaignName
      FROM cmx_dialer.campaign_settings s
      LEFT JOIN vicidial_campaigns c ON c.campaign_id = s.campaign_id
      WHERE s.campaign_type = 'OUTBOUND'${scopeFilter}
      ORDER BY campaignName ASC
    `,
    params
  );
  return rows;
}

const MACHINE_DISPOSITIONS = NON_HUMAN_DISPOSITIONS.filter((d) => d === "MACHINE" || d.startsWith("VOICEMAIL"));

async function getLeadsConnectTrends({ startDate, endDate, campaignIds }) {
  if (!campaignIds || campaignIds.length === 0) {
    return { startDate, endDate, days: [], hours: [] };
  }

  const { start, end } = await getEasternRangeBoundsForServerClock(startDate, endDate);
  const campaignInClause = campaignIds.map(() => "?").join(",");
  const nonHumanPlaceholders = NON_HUMAN_DISPOSITIONS.map(() => "?").join(",");
  const machinePlaceholders = MACHINE_DISPOSITIONS.map(() => "?").join(",");

  const outcomeColumns = `
    COUNT(*) AS dials,
    SUM(CASE WHEN disposition NOT IN (${nonHumanPlaceholders}) THEN 1 ELSE 0 END) AS answered,
    SUM(CASE WHEN disposition IN (${machinePlaceholders}) THEN 1 ELSE 0 END) AS machine,
    SUM(CASE WHEN disposition = 'NO_ANSWER' THEN 1 ELSE 0 END) AS noAnswer,
    SUM(CASE WHEN disposition = 'BUSY' THEN 1 ELSE 0 END) AS busy
  `;
  const params = [...NON_HUMAN_DISPOSITIONS, ...MACHINE_DISPOSITIONS, start, end, ...campaignIds];

  const [dayRows] = await db.execute(
    `
      SELECT DATE_FORMAT(call_started_at, '%Y-%m-%d') AS day, ${outcomeColumns},
             COUNT(DISTINCT agent_user) AS agents
      FROM cmx_dialer.dialer_call_log
      WHERE call_started_at BETWEEN ? AND ? AND campaign_id IN (${campaignInClause}) AND call_type = 'REGULAR' AND lead_id > 0
      GROUP BY day
      ORDER BY day
    `,
    params
  );

  const [hourRows] = await db.execute(
    `
      SELECT HOUR(call_started_at) AS hour, ${outcomeColumns}
      FROM cmx_dialer.dialer_call_log
      WHERE call_started_at BETWEEN ? AND ? AND campaign_id IN (${campaignInClause}) AND call_type = 'REGULAR' AND lead_id > 0
      GROUP BY hour
      ORDER BY hour
    `,
    params
  );

  // mysql2 returns SUM() as strings — same coercion as the rest of this file.
  const toCounts = (r) => ({
    dials: Number(r.dials) || 0,
    answered: Number(r.answered) || 0,
    machine: Number(r.machine) || 0,
    noAnswer: Number(r.noAnswer) || 0,
    busy: Number(r.busy) || 0,
  });

  return {
    startDate,
    endDate,
    days: dayRows.map((r) => ({ date: r.day, ...toCounts(r), agents: Number(r.agents) || 0 })),
    hours: hourRows.map((r) => ({ hour: Number(r.hour), ...toCounts(r) })),
  };
}

/*
==================================================
getCampaignSnapshot — Reports -> Snapshot page, per explicit request
==================================================
A screenshot-friendly summary for any number of campaigns, kept
SEPARATE per campaign (never combined). For each campaign:
  - totals: Total / Inbound / Outbound calls, AHT, hold and ACW — the
    Aggregated report's own numbers (getCampaignAgentBreakdown), so the
    two pages never disagree.
  - Total Phone Time (hours) = talk + hold, inbound and outbound, from
    the same agent_status_log segments AHT is built from. ACW isn't
    phone time.
  - Inbound Answer Rate = answered inbound calls (inbound_call_log) /
    (answered + abandoned (abandoned_call_log)).
  - Outbound Connect Rate = dials answered by a person / all dials
    (dialer_call_log, NON_HUMAN_DISPOSITIONS) — the Leads Calling
    Dashboard's rule, so both pages agree.
  - Outbound / inbound disposition breakdown (count and % of that
    direction's calls).
  - leads: for outbound campaigns with leads, the Leads Calling
    Dashboard's own per-campaign row (Total Leads, Remaining, Redials,
    Contact Rate) — null for any other campaign.
  - agents: one row per agent ON THIS CAMPAIGN — calls, phone hours,
    AHT/hold/ACW, dials, human-answered and connect rate.
campaignIds: an array (explicit selection), or null = every campaign
with activity in range (admin/wfm with nothing selected). A selected
campaign with no activity still gets a block of zeros.
==================================================
*/
async function getCampaignSnapshot({ startDate, endDate, campaignIds }) {
  if (Array.isArray(campaignIds) && campaignIds.length === 0) {
    return { startDate, endDate, campaigns: [] };
  }
  const { start, end } = await getEasternRangeBoundsForServerClock(startDate, endDate);

  const inList = (ids) => ids.map(() => "?").join(",");
  const campaignFilter = (col) => (campaignIds ? `AND ${col} IN (${inList(campaignIds)})` : "");
  const scopeParams = campaignIds || [];
  const nonHumanPlaceholders = inList(NON_HUMAN_DISPOSITIONS);

  const [breakdown, [abandonedRows], [dialRows], [outDispRows], [inDispRows], [nameRows], [agentRows], leadsCampaigns] =
    await Promise.all([
      getCampaignAgentBreakdown({ startDate, endDate, campaignIds }),
      db.execute(
        `SELECT campaign_id AS campaignId, COUNT(*) AS n
         FROM cmx_dialer.abandoned_call_log
         WHERE call_started_at >= ? AND call_started_at <= ? ${campaignFilter("campaign_id")}
         GROUP BY campaign_id`,
        [start, end, ...scopeParams]
      ),
      // Dials and human-answered per campaign AND agent (summed up for the
      // campaign total below).
      db.execute(
        `SELECT campaign_id AS campaignId, agent_user AS agentUser, COUNT(*) AS dials,
                SUM(CASE WHEN disposition NOT IN (${nonHumanPlaceholders}) THEN 1 ELSE 0 END) AS connected
         FROM cmx_dialer.dialer_call_log
         WHERE call_started_at >= ? AND call_started_at <= ? ${campaignFilter("campaign_id")}
         GROUP BY campaign_id, agent_user`,
        [...NON_HUMAN_DISPOSITIONS, start, end, ...scopeParams]
      ),
      db.execute(
        `SELECT campaign_id AS campaignId, disposition, COUNT(*) AS n
         FROM cmx_dialer.dialer_call_log
         WHERE call_started_at >= ? AND call_started_at <= ? ${campaignFilter("campaign_id")}
         GROUP BY campaign_id, disposition`,
        [start, end, ...scopeParams]
      ),
      db.execute(
        `SELECT campaign_id AS campaignId, disposition, COUNT(*) AS n
         FROM cmx_dialer.inbound_call_log
         WHERE call_started_at >= ? AND call_started_at <= ? ${campaignFilter("campaign_id")}
         GROUP BY campaign_id, disposition`,
        [start, end, ...scopeParams]
      ),
      db.execute(
        campaignIds
          ? `SELECT campaign_id, campaign_name FROM vicidial_campaigns WHERE campaign_id IN (${inList(campaignIds)})`
          : `SELECT campaign_id, campaign_name FROM vicidial_campaigns`,
        scopeParams
      ),
      db.execute(`SELECT vicidial_user, full_name FROM cmx_dialer.app_users WHERE vicidial_user IS NOT NULL`),
      getLeadsCampaignsWithLeads(campaignIds),
    ]);

  // Leads metrics — the Leads Calling Dashboard's own per-campaign rows.
  const leadsIds = leadsCampaigns.map((c) => c.campaignId);
  const leadsDashboard = leadsIds.length
    ? await getLeadsCallingDashboard({ startDate, endDate, campaignIds: leadsIds })
    : { campaigns: [] };
  const leadsById = new Map(leadsDashboard.campaigns.map((c) => [c.campaignId, c]));

  const nameById = new Map(nameRows.map((r) => [r.campaign_id, r.campaign_name]));
  const fullNameByUser = new Map(agentRows.map((a) => [a.vicidial_user, a.full_name]));
  const breakdownById = new Map(breakdown.campaigns.map((c) => [c.campaignId, c]));
  const abandonedById = new Map(abandonedRows.map((r) => [r.campaignId, Number(r.n) || 0]));

  const dialsByCampaign = new Map(); // campaignId -> Map(agentUser -> { dials, connected })
  for (const r of dialRows) {
    if (!dialsByCampaign.has(r.campaignId)) dialsByCampaign.set(r.campaignId, new Map());
    dialsByCampaign.get(r.campaignId).set(r.agentUser, { dials: Number(r.dials) || 0, connected: Number(r.connected) || 0 });
  }
  function dispositionsByCampaign(rows) {
    const m = new Map();
    for (const r of rows) {
      if (!m.has(r.campaignId)) m.set(r.campaignId, []);
      m.get(r.campaignId).push({ disposition: r.disposition, count: Number(r.n) || 0 });
    }
    return m;
  }
  const outDisp = dispositionsByCampaign(outDispRows);
  const inDisp = dispositionsByCampaign(inDispRows);
  const withPct = (list, total) =>
    (list || [])
      .map((d) => ({ ...d, pct: pct(d.count, total) }))
      .sort((a, b) => b.count - a.count || String(a.disposition).localeCompare(String(b.disposition)));

  const ids = campaignIds
    ? [...campaignIds]
    : [...new Set([...breakdownById.keys(), ...abandonedById.keys(), ...dialsByCampaign.keys(), ...inDisp.keys()])];

  const campaigns = ids
    .map((id) => {
      const b = breakdownById.get(id);
      const t = b?.totals;
      const agentDials = dialsByCampaign.get(id) || new Map();
      let dials = 0;
      let connected = 0;
      for (const d of agentDials.values()) {
        dials += d.dials;
        connected += d.connected;
      }
      const inboundAnswered = t?.totalInbound || 0;
      const abandoned = abandonedById.get(id) || 0;
      const inboundOffered = inboundAnswered + abandoned;

      // Agents: the Aggregated report's rows for this campaign, plus anyone
      // who only shows up in the dial log.
      const agentsByUser = new Map();
      for (const a of b?.agents || []) {
        agentsByUser.set(a.vicidialUser, {
          vicidialUser: a.vicidialUser,
          fullName: a.fullName,
          totalCalls: a.totalCalls,
          inboundCalls: a.totalInbound,
          outboundCalls: a.totalOutbound,
          phoneHours: (a.ibPhoneSeconds + a.obPhoneSeconds) / 3600,
          ahtInboundSeconds: a.ahtInboundSeconds,
          ahtOutboundSeconds: a.ahtOutboundSeconds,
          avgIbHoldSeconds: a.avgIbHoldSeconds,
          avgObHoldSeconds: a.avgObHoldSeconds,
          avgIbAcwSeconds: a.avgIbAcwSeconds,
          avgObAcwSeconds: a.avgObAcwSeconds,
        });
      }
      for (const [user, d] of agentDials) {
        const row =
          agentsByUser.get(user) ||
          { vicidialUser: user, fullName: fullNameByUser.get(user) || user, totalCalls: 0, inboundCalls: 0, outboundCalls: 0, phoneHours: 0 };
        row.outboundDials = d.dials;
        row.outboundConnected = d.connected;
        row.outboundConnectRatePct = pct(d.connected, d.dials);
        agentsByUser.set(user, row);
      }
      const agents = [...agentsByUser.values()].sort(
        (x, y) => y.totalCalls - x.totalCalls || String(x.fullName).localeCompare(String(y.fullName))
      );

      const leads = leadsById.get(id);
      return {
        campaignId: id,
        campaignName: nameById.get(id) || b?.campaignName || id || "Unassigned",
        totals: {
          totalCalls: inboundAnswered + (t?.totalOutbound || 0),
          inboundCalls: inboundAnswered,
          outboundCalls: t?.totalOutbound || 0,
          phoneHours: ((t?.ibPhoneSeconds || 0) + (t?.obPhoneSeconds || 0)) / 3600,
          inboundOffered,
          inboundAbandoned: abandoned,
          inboundAnswerRatePct: pct(inboundAnswered, inboundOffered),
          outboundDials: dials,
          outboundConnected: connected,
          outboundConnectRatePct: pct(connected, dials),
          ahtInboundSeconds: t?.ahtInboundSeconds ?? null,
          ahtOutboundSeconds: t?.ahtOutboundSeconds ?? null,
          avgIbHoldSeconds: t?.avgIbHoldSeconds ?? null,
          avgObHoldSeconds: t?.avgObHoldSeconds ?? null,
          avgIbAcwSeconds: t?.avgIbAcwSeconds ?? null,
          avgObAcwSeconds: t?.avgObAcwSeconds ?? null,
        },
        outboundDispositions: withPct(outDisp.get(id), dials),
        inboundDispositions: withPct(inDisp.get(id), inboundAnswered),
        leads: leads
          ? {
              totalLeads: leads.totalLeads,
              remainingNewLeads: leads.remainingNewLeads,
              remainingRedialLeads: leads.remainingRedialLeads,
              resolvedViaInbound: leads.resolvedViaInbound,
              totalRedials: leads.totalRedials,
              avgRedialsPerNumber: leads.avgRedialsPerNumber,
              contactRatePct: leads.contactRatePct,
            }
          : null,
        agents,
      };
    })
    .sort((a, b) => String(a.campaignName).localeCompare(String(b.campaignName)));

  return { startDate, endDate, campaigns };
}

module.exports = {
  getCampaignSnapshot,
  getTodayStats,
  getTodayStatsAggregate,
  getEasternDayBoundsForServerClock,
  getEasternRangeBoundsForServerClock,
  getVoicemailDashboardWindowForServerClock,
  getReportingSummary,
  getCampaignAgentBreakdown,
  getLeadsCampaignsWithLeads,
  getLeadsCallingDashboard,
  getLeadsConnectTrends,
  getConnectTrendsCampaigns,
};