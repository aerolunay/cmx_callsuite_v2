import { useEffect, useRef, useState } from "react";
import { useNavigate, Navigate } from "react-router-dom";
import Header from "../components/Header";
import ContactDetailsCard from "../components/ContactDetailsCard";
import CallLogTable from "../components/CallLogTable";
import AbandonedVoicemailTable from "../components/AbandonedVoicemailTable";
import ScheduledCallbacksTable from "../components/ScheduledCallbacksTable";
import StatsPanel from "../components/StatsPanel";
import { api } from "../api";
import { useAuth } from "../context/AuthContext";
import { useDialerSocketMessages } from "../context/DialerSocketContext";
import { MiniPhone } from "../components/MiniPhone";
import {
  getOutboundDispositionsForCampaign,
  getInboundDispositionsForCampaign,
  dispositionLabel,
} from "../constants/dispositions";
import { formatDuration, durationColorFor } from "../utils/format";
import { playConnectedBeep } from "../utils/audio";
import { useFlashingTitle } from "../hooks/useFlashingTitle";
import { usePhone } from "../context/PhoneContext";
import { useMediaQuery, COMPACT_DIALER_QUERY } from "../hooks/useMediaQuery";
import Modal from "../modals/Modal";


// Agent-selectable statuses. IN_CALL and AFTER_CALL_WORK are set only
// by the backend in response to real call events — never offered here.
// AUX_CB removed — JsSIP's own call-gating on the agent's registered
// extension now covers what it used to protect against; Callback
// shares READY with Dial Next Number instead of its own status.
// MANUAL_CALLBACK ("Callback") — per explicit request: work scheduled
// callbacks. No Auto Dial / Dial Next and no inbound calls, but manual dials
// and callbacks work (see canPlaceCalls below and dialerRoutes start-call).
const MANUAL_STATUSES = [
  { value: "READY", label: "Ready" },
  { value: "MANUAL_CALLBACK", label: "Callback" },
  { value: "NOT_READY", label: "Not Ready" },
  { value: "AD_HOC", label: "Ad-Hoc" },
  { value: "LUNCH_BREAK", label: "Lunch/Break" },
  { value: "BIO_BREAK", label: "Bio-Break" },
  { value: "ADMIN", label: "Admin" },
  { value: "MEETING", label: "Meeting" },
  { value: "TRAINING", label: "Training" },
];

const STATUS_LABELS = {
  NOT_READY: "Not Ready",
  READY: "Ready",
  MANUAL_CALLBACK: "Callback",
  AD_HOC: "Ad-Hoc",
  LUNCH_BREAK: "Lunch/Break",
  BIO_BREAK: "Bio-Break",
  ADMIN: "Admin",
  MEETING: "Meeting",
  TRAINING: "Training",
  IN_CALL: "In Call",
  AFTER_CALL_WORK: "After Call Work",
  ON_HOLD: "On Hold",
  MICROSIP_OUTBOUND: "On a MicroSIP Call",
};

// Internal call-progress states from dialerService.js, mapped to
// agent-facing text. Distinct from the 5 agent statuses above — this
// tracks the two-leg Originate flow itself while a call is in progress.
const CALL_STATUS_LABELS = {
  ringing_agent: "Ringing your phone…",
  agent_connected: "Connected — dialing customer…",
  ringing_customer: "Ringing customer…",
  customer_connected: "Customer connected",
  ended: "Call ended",
};

export default function DialerPage() {
  const phone = usePhone();
  const { agent, refreshAgent } = useAuth();
  const navigate = useNavigate();

  // REMOVED, per explicit request — the old single "Main Campaign"
  // concept (localStorage's cmx_dialer_campaign, one fixed object for
  // the whole session) is retired. Everything that used to read
  // `campaign` now reads either workingCampaigns (the agent's real,
  // live selection — already fetched below for the badge row) or the
  // SPECIFIC call's own campaignId (see outboundCampaign, and
  // call.campaignId/inboundCall.campaignId used further down for
  // disposition options).
  const [myCampaigns, setMyCampaigns] = useState([]); // full assignment list — powers the Stats/Call Log filter dropdown
  // Per explicit request — Stats and Call Log now show EVERY campaign
  // this agent has touched today by default ("" = All), with this
  // dropdown letting them narrow down to one specific campaign. Shared
  // by both StatsPanel and CallLogTable below, so they always stay in
  // sync with each other.
  const [statsCampaignFilter, setStatsCampaignFilter] = useState("");
  // Per explicit request — manual dial while working 2+ blended
  // campaigns needs to ask which one to call from (there's no
  // originating call to infer it from, unlike Callback — see
  // handleCallBack, which uses the call log row's own campaign_id
  // instead and never shows this popup at all). Holds the phone
  // number waiting on a campaign pick; null means the popup is closed.
  const [pendingManualDialNumber, setPendingManualDialNumber] = useState(null);
  const [pendingManualDialExtension, setPendingManualDialExtension] = useState(""); // carried alongside the number through the campaign-pick popup
  const [agentStatus, setAgentStatus] = useState(null); // { status, elapsedSeconds }
  const [statusDraft, setStatusDraft] = useState("NOT_READY");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  // Baseline + wall-clock counting instead of diffing server
  // timestamps against the browser's clock (see agentStatusService.js
  // comments — that comparison is what caused a bogus multi-hour
  // reading when server/client clocks or timezones disagreed).
  //
  // Initialized to null, not Date.now() — React's rules flag calling
  // an impure function directly during render, even just once at
  // mount. Provably safe here: the tick() effect below that reads
  // baseAtRef.current is gated behind `if (!agentStatus) return`, and
  // every single code path that sets agentStatus (search
  // baseAtRef.current in this file) ALSO sets baseAtRef.current in
  // the same breath — so this initial value is guaranteed to be
  // overwritten before tick() ever gets a chance to read it.
  const baseElapsedRef = useRef(0);
  const baseAtRef = useRef(null);

  const [lead, setLead] = useState(null);
  const [call, setCall] = useState(null); // { callId, room, status }
  const [inboundCall, setInboundCall] = useState(null); // { status, room, callerIdNumber }

  // Per explicit request — per-campaign custom disposition overrides,
  // editable via Admin -> Campaigns -> Dispositions (see
  // AdminCampaignsSection.jsx / campaignDispositionService.js).
  // Fetched lazily per campaignId as calls come in, NOT for every
  // campaign up front — most campaigns never customize this, so
  // there's no reason to fetch for a campaignId this agent may never
  // actually see a call for in this session. Keyed by campaignId so
  // switching between campaigns during a shift never re-fetches the
  // same one twice. See effectiveInboundDispositions/
  // effectiveOutboundDispositions below for how this cache is
  // actually consumed — falls back to the existing hardcoded
  // getInboundDispositionsForCampaign/getOutboundDispositionsForCampaign
  // (BSMSC/BSCSR overrides and the generic list included) whenever a
  // campaign has no cache entry yet, or its cached entry says that
  // direction isn't customized.
  const [campaignDispositionsCache, setCampaignDispositionsCache] = useState({});

  // Fetches once per campaignId, for whichever of inbound/outbound
  // currently has an active call — fires on both inboundCall and call
  // since either can independently become active (blended campaigns).
  // Deliberately fire-and-forget with a silent catch: if this fetch
  // fails, effectiveInboundDispositions/effectiveOutboundDispositions
  // below simply keep falling back to the existing hardcoded lists,
  // exactly as if this feature didn't exist yet — a transient network
  // hiccup here should never block an agent from dispositioning a
  // real call.
  useEffect(() => {
    const campaignId = inboundCall?.campaignId || call?.campaignId;
    if (!campaignId || campaignDispositionsCache[campaignId]) return;
    api
      .getCampaignDispositionsForAgent(campaignId)
      .then((data) => {
        setCampaignDispositionsCache((prev) => ({ ...prev, [campaignId]: data }));
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboundCall?.campaignId, call?.campaignId]);

  // Effective = this campaign's custom override, if one exists AND is
  // actually enabled for this direction; otherwise the existing
  // hardcoded fallback (BSMSC/BSCSR overrides, or the generic list for
  // everyone else) — completely unchanged from before this feature
  // existed. See campaignDispositionsCache's own comment above for why
  // a missing cache entry (not yet fetched, or fetch failed) also
  // falls through to the hardcoded list rather than showing nothing.
  function effectiveInboundDispositions(campaignId) {
    const cached = campaignDispositionsCache[campaignId];
    if (cached?.inboundEnabled && cached.inbound?.length) return cached.inbound;
    return getInboundDispositionsForCampaign(campaignId);
  }

  function effectiveOutboundDispositions(campaignId) {
    const cached = campaignDispositionsCache[campaignId];
    if (cached?.outboundEnabled && cached.outbound?.length) return cached.outbound;
    return getOutboundDispositionsForCampaign(campaignId);
  }
  useFlashingTitle(inboundCall?.status === "ringing_agent");
  const [inboundFirstName, setInboundFirstName] = useState("");
  const [inboundLastName, setInboundLastName] = useState("");
  const [inboundComments, setInboundComments] = useState("");
  // Trunk-line calls show the TRUNK's own Caller ID, not the actual
  // customer's — this lets the agent manually record the real number
  // to call back, separate from (and preferred over) the unreliable
  // auto-populated Caller ID for this scenario.
  const [inboundCallbackNumber, setInboundCallbackNumber] = useState("");
  const [inboundDisposition, setInboundDisposition] = useState("");
  const [inboundCallbackAt, setInboundCallbackAt] = useState("");
  const [inboundSetNotReady, setInboundSetNotReady] = useState(false);
  // Per explicit request — "Switch to Callback after saving". Either this or
  // Not Ready (or neither) — ticking one clears the other.
  const [inboundManualCallback, setInboundManualCallback] = useState(false);

  const [disposition, setDisposition] = useState("");
  const [comments, setComments] = useState("");
  const [callbackAt, setCallbackAt] = useState("");
  const [setNotReadyAfterSave, setSetNotReadyAfterSave] = useState(false);
  const [manualCallbackAfterSave, setManualCallbackAfterSave] = useState(false);
  const [callLogVersion, setCallLogVersion] = useState(0);
  // Which tab of the Call Logs / Abandoned & Voicemail container is
  // showing — see the browser-tab-style card right above CallLogTable
  // below. Per explicit request: the two live in the same container,
  // switched between rather than both always showing at once.
  const [callLogTab, setCallLogTab] = useState("callLog"); // "callLog" | "abandonedVoicemail"

  // Per explicit request — agents shrink this window to make room for
  // other tools. Below 900px wide the page goes single-column with the
  // phone filling the width, and Call Logs / Abandoned & Voicemail move
  // into a section that's hidden by default (showHistoryCompact) with a
  // summarized Number / Name / Call Date-Time table. Full width always
  // shows them, unchanged.
  const isCompact = useMediaQuery(COMPACT_DIALER_QUERY);
  const [showHistoryCompact, setShowHistoryCompact] = useState(false);
  // Hidden again every time the window becomes narrow — same rule as
  // StatsPanel's own compact default.
  const [appliedCompact, setAppliedCompact] = useState(isCompact);
  if (isCompact !== appliedCompact) {
    setAppliedCompact(isCompact);
    if (isCompact) setShowHistoryCompact(false);
  }
  // NEW — per explicit request: manual-dial callback blocking. When a
  // manually-dialed number already has a pending (status = 'NEW')
  // entry in the Abandoned & Voicemail tab, the call is blocked
  // entirely and this holds enough info to show the explanatory modal
  // and, once dismissed, switch to that tab with the matching row
  // highlighted. Never checked for outbound campaign/lead dialing —
  // only handleManualDial calls checkCallbackPending at all.
  const [callbackBlockKey, setCallbackBlockKey] = useState(null);
  // Separate from callbackBlockKey above — controls only the modal's
  // own visibility. callbackBlockKey needs to stay set AFTER dismissal
  // too (that's what actually drives AbandonedVoicemailTable's
  // highlight), so clearing both together on dismiss would mean the
  // highlight never actually shows.
  const [showCallbackBlockModal, setShowCallbackBlockModal] = useState(false);

  const [error, setError] = useState("");
  // Per explicit request — AMD/Busy/No Answer end the call
  // automatically, with no disposition form at all (the agent never
  // spoke to anyone). This shows a brief, dismissible notice instead,
  // driven by the "callAutoResolved" WS message.
  const [autoResolvedNotice, setAutoResolvedNotice] = useState("");
  const [busy, setBusy] = useState(false);
  // True for a few seconds after next-lead answers INBOUND_WAITING — an
  // inbound caller this agent can take is waiting, so Auto Dial holds off
  // (instead of retrying in a tight loop) while the inbound call rings them.
  const [inboundWaitingHold, setInboundWaitingHold] = useState(false);
  // REAL BUG FIX, confirmed live — when Asterisk couldn't reach the
  // agent's phone (agent leg Originate failed), Auto Dial retried
  // instantly: ~50 failed dials in 4s for one agent right after login.
  // True for a few seconds after such a failure, so Auto Dial waits.
  const [agentLegFailedHold, setAgentLegFailedHold] = useState(false);
  const [hasLeads, setHasLeads] = useState(true); // optimistic default — avoids a flash of "no leads" before the check resolves
  // Per explicit request — an admin paused lead dialing for this campaign
  // (Admin -> Leads/Auto-Dial). hasLeads is false too; this only changes
  // the message. Manual dial and callbacks still work.
  const [leadDialingPaused, setLeadDialingPaused] = useState(false);

  function applyHasLeadsCheck(data) {
    setHasLeads(data.hasLead);
    setLeadDialingPaused(data.code === "LEAD_DIALING_PAUSED");
  }
  // How many campaigns THIS agent is actually assigned to. Used purely
  // to decide whether "Change campaign" should even be shown — an
  // agent with only one assignment has nothing to change TO, so the
  // control is just noise. Defaults to 2 (not 0/1) so the button
  // doesn't flash-hide before this resolves — fails open toward
  // showing it, never toward hiding a control someone might actually
  // need.
  const [myCampaignCount, setMyCampaignCount] = useState(2);
  // Per explicit request — for a multi-campaign agent, shows which
  // campaign(s) they're currently working, highlighting whichever one
  // an active inbound call actually came from. Only rendered when
  // there's genuinely more than one — a single-campaign agent keeps
  // today's plain header untouched, see the JSX below.
  const [workingCampaigns, setWorkingCampaigns] = useState([]);

  const elapsedTimerRef = useRef(null);

  useEffect(() => {
    if (!inboundWaitingHold) return;
    const timeout = setTimeout(() => setInboundWaitingHold(false), 3000);
    return () => clearTimeout(timeout);
  }, [inboundWaitingHold]);

  useEffect(() => {
    if (!agentLegFailedHold) return;
    const timeout = setTimeout(() => setAgentLegFailedHold(false), 10000);
    return () => clearTimeout(timeout);
  }, [agentLegFailedHold]);

  useEffect(() => {
    if (!autoResolvedNotice) return;
    const timeout = setTimeout(() => setAutoResolvedNotice(""), 6000);
    return () => clearTimeout(timeout);
  }, [autoResolvedNotice]);

  // UPDATED — replaces the old localStorage-driven "Main Campaign"
  // check entirely. The redirect-to-select-campaign logic now depends
  // on the REAL server-side working-campaign selection (not a stale
  // local cache) — if the agent genuinely has zero campaigns selected
  // (e.g. a brand new login that hasn't been through
  // CampaignSelectPage.jsx yet, or their selection was somehow
  // cleared), send them there; otherwise proceed with whatever's
  // actually on file.
  // Also re-run after every call (see refreshAfterCall) so admin changes —
  // campaign assignments, Auto/Manual dial, campaign type — reach the
  // agent without a browser refresh. State is only replaced when it
  // actually changed, so nothing keyed on these lists re-runs needlessly.
  function loadCampaigns() {
    api
      .getMyCampaigns()
      .then((data) => {
        const list = data.campaigns || [];
        setMyCampaigns((prev) => (JSON.stringify(prev) === JSON.stringify(list) ? prev : list));
        setMyCampaignCount(list.length);
        // Cross-reference with the agent's actual CURRENT working
        // selection (agent_working_campaigns, server-side source of
        // truth — see dialerRoutes.js's working-campaigns route) so
        // the badge row reflects reality even if it's ever out of sync
        // with the assignment list above.
        api
          .getWorkingCampaigns()
          .then((workingData) => {
            const workingIds = workingData.campaignIds || [];
            const working = list.filter((c) => workingIds.includes(c.campaign_id));
            if (working.length === 0) {
              navigate("/select-campaign");
              return;
            }
            setWorkingCampaigns((prev) => (JSON.stringify(prev) === JSON.stringify(working) ? prev : working));
          })
          .catch(() => navigate("/select-campaign")); // can't confirm a real selection exists — safest is to send them through the picker rather than guess
      })
      .catch(() => {}); // fail open — keeps the default of 2, so "Change campaign" stays visible rather than silently vanishing on an error
  }

  useEffect(() => {
    loadCampaigns();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Per explicit request — admin changes (campaign assignments, campaign
  // settings, phone login, ...) take effect for the agent after their
  // current call instead of needing a browser refresh. Called once the
  // call is fully over: disposition saved, or auto-resolved.
  function refreshAfterCall() {
    refreshAgent();
    loadCampaigns();
  }

  // Whichever campaign OUTBOUND dialing/lead-pulling should use —
  // derived, never stored. At most one working campaign can be OUTBOUND
  // (server-enforced — see dialerRoutes.js's POST
  // /dialer/working-campaigns). Per explicit request it can now be
  // worked together with BLENDED campaigns, whose inbound callers are
  // offered first; that one OUTBOUND campaign is still where leads come
  // from. Otherwise a single working campaign is the context, and 2
  // BLENDED campaigns have none (blended campaigns never have leads by
  // design — see campaignRoutes.js).
  const outboundCampaign =
    workingCampaigns.find((c) => c.campaign_type === "OUTBOUND") || (workingCampaigns.length === 1 ? workingCampaigns[0] : null);

  // Hide "Dial Next Number" entirely for campaigns with no leads at
  // all (e.g. CMXBSMSC, which is inbound-only and relies on the
  // Callback feature instead). Also re-checks every time the agent
  // goes READY, not just once when the campaign first loads — REAL
  // BUG FIX: this used to only run on campaign change, so once
  // hasLeads flipped to false (a real "no leads found" during
  // dialing), the only way back was refreshing the page or switching
  // campaigns and back — even after new leads were added or old ones
  // reset. Re-running it right as the agent becomes able to dial
  // again makes this self-healing with no manual refresh needed.
  useEffect(() => {
    if (!outboundCampaign) return;
    if (agentStatus?.status !== "READY") return;
    api
      .hasLeads(outboundCampaign.campaign_id)
      .then(applyHasLeadsCheck)
      .catch(() => setHasLeads(true)); // fail open — don't hide the button just because this check errored
  }, [outboundCampaign, agentStatus?.status]);

  // Per explicit request — agents shouldn't need to switch auxes
  // (toggle their own status) at all to recover once leads are
  // replenished. While hasLeads is false, keep quietly re-checking in
  // the background every 20s; stops on its own the moment it comes
  // back true (this effect re-runs and its own cleanup clears the
  // interval, since hasLeads is in the dependency array). No interval
  // runs at all once hasLeads is true — nothing to recover from.
  useEffect(() => {
    if (!outboundCampaign) return;
    if (hasLeads) return;

    const interval = setInterval(() => {
      api
        .hasLeads(outboundCampaign.campaign_id)
        .then(applyHasLeadsCheck)
        .catch(() => {}); // transient poll failure — just try again next tick
    }, 20000);

    return () => clearInterval(interval);
  }, [outboundCampaign, hasLeads]);

  // Restore an in-progress call after a page refresh or the app being
  // fully closed and reopened. The backend (dialerService.js's
  // activeCalls Map / inboundCallService.js's singleton) kept tracking
  // the real call the whole time — only the React state here was ever
  // wiped. Runs once on mount, alongside the existing status fetch.
  //
  // Also re-run whenever the live connection reconnects, and whenever the
  // agent is in After Call Work with no call on screen (see the stuck-ACW
  // effect below) — messages sent while the connection was down are never
  // replayed, so this is how the page catches up. Resolves to whether the
  // backend still has any call for this agent.
  function restoreCurrentCalls() {
    const outbound = api
      .getCurrentCall()
      .then((data) => {
        if (!data.call) return false;
        // Same call already on screen (a reconnect catch-up) — merge, so
        // page-only details like a callback's source row aren't lost.
        const sameCall = call && call.callId === data.call.callId;
        setCall((prev) => (prev && prev.callId === data.call.callId ? { ...prev, ...data.call } : data.call));
        // Every call carries its lead, but the disposition form can't
        // show without one — fall back to the call's own number.
        setLead((prev) =>
          sameCall && prev ? prev : data.call.lead || { lead_id: data.call.leadId || 0, phone_number: data.call.phoneNumber }
        );
        return true;
      })
      .catch(() => null);

    const inbound = api
      .getCurrentInboundCall()
      .then((data) => {
        if (!data.call) return false;
        setInboundCall((prev) => (prev && prev.callId === data.call.callId ? { ...prev, ...data.call } : data.call));
        return true;
      })
      .catch(() => null);

    return Promise.all([outbound, inbound]).then(([o, i]) => (o === null || i === null ? null : o || i));
  }

  useEffect(() => {
    restoreCurrentCalls();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Tracks whether the initial GET /dialer/status fetch has actually
  // RESOLVED (regardless of whether it found an open row) — needed
  // because agentStatus itself starts as null and stays null both
  // while "still loading" AND when "confirmed no open row exists yet"
  // (a genuinely fresh login, before the agent's first-ever status
  // row is created). Without this, those two very different states
  // were indistinguishable, and the stamping effect below could never
  // tell "wait for the fetch" apart from "there's really nothing
  // here, go create it."
  const [statusCheckDone, setStatusCheckDone] = useState(false);

  function loadStatus() {
    return api
      .getStatus()
      .then((data) => {
        if (data.status) {
          setAgentStatus(data.status);
          setStatusDraft(data.status.status);
          baseElapsedRef.current = data.status.elapsedSeconds;
          baseAtRef.current = Date.now();
        }
      })
      .catch((err) => setError(err.message))
      .finally(() => setStatusCheckDone(true));
  }

  useEffect(() => {
    loadStatus();
  }, []);

  // REAL BUG FIX — agents stuck in After Call Work with no disposition
  // form. The form needs the call on screen, and two things lost it: a
  // dropped live connection (status/call messages sent meanwhile are
  // never replayed) and a backend restart (every in-memory call is gone).
  // When in ACW with no call on screen, ask the backend for it; if the
  // backend has none either, there's nothing left to disposition, so
  // offer a way back to Ready instead of trapping the agent.
  const acwWithoutCall = agentStatus?.status === "AFTER_CALL_WORK" && !(call && lead) && !inboundCall;
  const [acwCallLost, setAcwCallLost] = useState(false);

  useEffect(() => {
    if (!acwWithoutCall) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: clearing the fallback once a call (or a new status) is back, not a data fetch.
      setAcwCallLost(false);
      return;
    }
    // A short grace period first — normally the call's own messages
    // land right alongside the ACW status change.
    const timeout = setTimeout(() => {
      restoreCurrentCalls().then((found) => {
        if (found === false) setAcwCallLost(true);
      });
    }, 1500);
    return () => clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acwWithoutCall]);

  // REAL BUG FIX, confirmed live — an agent's page missed the message
  // that her auto-resolved call had ended (live connection hiccup), so it
  // kept showing the call; Auto Dial won't run with a call on screen, and
  // she sat READY on the server with no dials for 25+ minutes until a
  // refresh. The reconnect and stuck-ACW catch-ups above don't cover
  // that. So every 30s, compare with the server: take its status if it
  // differs, and if it says READY / Callback with no call while this page
  // still shows one, that call is over — clear it the same way
  // callAutoResolved does.
  useEffect(() => {
    const interval = setInterval(async () => {
      if (busy) return;
      try {
        const data = await api.getStatus();
        const serverStatus = data.status?.status;
        if (!serverStatus) return;
        if (serverStatus !== agentStatus?.status) {
          setAgentStatus(data.status);
          setStatusDraft(serverStatus);
          baseElapsedRef.current = data.status.elapsedSeconds;
          baseAtRef.current = Date.now();
        }
        if (!call || (serverStatus !== "READY" && serverStatus !== "MANUAL_CALLBACK")) return;
        const current = await api.getCurrentCall();
        if (current.call && current.call.callId === call.callId) {
          // Same call — but if it ended while this page missed the
          // message, take the server's status so the disposition form
          // shows (an ended call blocks dialing until it's dispositioned).
          if (current.call.status !== call.status) {
            setCall((prev) => (prev && prev.callId === current.call.callId ? { ...prev, status: current.call.status } : prev));
          }
          return;
        }
        const staleCallId = call.callId;
        setCall((prev) => (prev && prev.callId === staleCallId ? null : prev));
        setLead(null);
        setDisposition("");
        setComments("");
        setCallbackAt("");
        setSetNotReadyAfterSave(false);
        setManualCallbackAfterSave(false);
        setCallLogVersion((v) => v + 1);
        refreshAfterCall();
      } catch {
        // transient failure — try again on the next tick
      }
    }, 30000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentStatus?.status, call?.callId, busy]);

  async function handleReturnToReadyAfterLostCall() {
    setError("");
    setBusy(true);
    try {
      const data = await api.setStatus("READY", workingCampaigns[0]?.campaign_id);
      setAgentStatus(data.status);
      setStatusDraft(data.status.status);
      baseElapsedRef.current = data.status.elapsedSeconds;
      baseAtRef.current = Date.now();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // REAL BUG FIX — per explicit request: right after a genuinely
  // fresh login, the agent has NO open status row at all yet — one is
  // only ever created the moment they manually pick something from
  // the dropdown for the first time. Confirmed directly via the
  // Network tab: no automatic POST /dialer/status ever fired, only
  // the initial GET (which correctly came back with no status). That
  // meant this effect's OWN earlier version — which only handled "an
  // EXISTING row has the wrong/missing campaign" — never had anything
  // to act on, since agentStatus stayed null the whole time. Now
  // handles BOTH real cases: no row at all (create one, defaulting to
  // NOT_READY, correctly tagged from the start) and an existing row
  // with a mismatched campaign (stamp it, as before).
  //
  // campaignStampedRef guards this to run AT MOST ONCE per mount, and
  // the relatedCampaignId comparison (for the "existing row" case)
  // means it's a genuine no-op on every ordinary page refresh AFTER
  // the first correct stamp — critical to not resurrect the earlier
  // "status resets on every refresh" bug (see ws.js's own fix for
  // that), since setStatus() always closes and reopens the row, which
  // must only ever happen when something has actually changed.
  const campaignStampedRef = useRef(false);

  useEffect(() => {
    if (workingCampaigns.length === 0) return;
    if (!statusCheckDone) return; // still waiting to know whether a row already exists
    if (campaignStampedRef.current) return;

    // Purely a DISPLAY value now (see adminRoutes.js's Live Dashboard
    // query — it overrides to "MULTI" independently, based on the real
    // agent_working_campaigns row count, regardless of whatever's
    // stamped here) — so whichever working campaign happens to be
    // first is a fine, harmless representative even for a
    // multi-campaign agent.
    const primaryCampaignId = workingCampaigns[0].campaign_id;

    if (!agentStatus) {
      // Confirmed: no status row exists at all — create the very
      // first one now, correctly tagged, instead of leaving the agent
      // with no status (and invisible on the Live Dashboard) until
      // they happen to touch the dropdown themselves.
      campaignStampedRef.current = true;
      api
        .setStatus("NOT_READY", primaryCampaignId)
        .then((data) => {
          setAgentStatus(data.status);
          setStatusDraft(data.status.status);
          baseElapsedRef.current = data.status.elapsedSeconds;
          baseAtRef.current = Date.now();
        })
        .catch(() => {
          campaignStampedRef.current = false;
        });
      return;
    }

    if (agentStatus.relatedCampaignId === primaryCampaignId) {
      campaignStampedRef.current = true;
      return;
    }

    campaignStampedRef.current = true;
    api
      .setStatus(agentStatus.status, primaryCampaignId)
      .then((data) => {
        setAgentStatus(data.status);
        baseElapsedRef.current = data.status.elapsedSeconds;
        baseAtRef.current = Date.now();
      })
      .catch(() => {
        campaignStampedRef.current = false; // allow a retry on the next render if this failed
      });
  }, [workingCampaigns, agentStatus, statusCheckDone]);

  useEffect(() => {
    clearInterval(elapsedTimerRef.current);
    if (!agentStatus) return;

    function tick() {
      const realElapsed = Math.floor((Date.now() - baseAtRef.current) / 1000);
      setElapsedSeconds(baseElapsedRef.current + realElapsed);
    }

    tick();
    elapsedTimerRef.current = setInterval(tick, 1000);
    return () => clearInterval(elapsedTimerRef.current);
  }, [agentStatus]);

  useDialerSocketMessages((message) => {
    // The live connection dropped and came back — catch up on whatever
    // status/call messages were missed while it was down.
    if (message.type === "socketReconnected") {
      loadStatus();
      restoreCurrentCalls();
      return;
    }

    // An admin paused / started lead dialing — re-check this campaign now
    // instead of waiting for the periodic no-leads check.
    if (message.type === "leadDialingChanged") {
      if (outboundCampaign && outboundCampaign.campaign_id === message.campaignId) {
        api.hasLeads(outboundCampaign.campaign_id).then(applyHasLeadsCheck).catch(() => {});
      }
      return;
    }

    if (message.type === "forceLogout") {
      const reasonText =
        message.reason === "kicked_by_admin"
          ? "An administrator has logged you out."
          : message.reason === "session_timeout_12h"
            ? "You've been automatically logged out after 12 hours. Please log back in."
            : "You've been logged out.";
      window.alert(reasonText);
      navigate("/login");
      return;
    }

    if (message.type === "agentStatus") {
      setAgentStatus({ status: message.status, elapsedSeconds: message.elapsedSeconds });
      setStatusDraft(message.status);
      baseElapsedRef.current = message.elapsedSeconds;
      baseAtRef.current = Date.now();
      // A status transition means the PREVIOUS period just closed with
      // a final duration_seconds — worth refreshing stats now rather
      // than waiting for the next disposition save.
      setCallLogVersion((v) => v + 1);
    }

    if (message.type === "callStatus") {
      setCall((prev) => {
        if (!prev || prev.callId !== message.callId) return prev;
        return { ...prev, status: message.status, onHold: message.onHold };
      });
    }

    // Per explicit request — AMD/Busy/No Answer end the call
    // automatically on the backend, with no disposition form (the
    // agent never spoke to anyone). Mirrors handleSaveDisposition's
    // own cleanup below, since there's no form submission here to
    // react to locally — this WS message is the ONLY signal the
    // frontend gets that the call is over.
    if (message.type === "callAutoResolved") {
      // Per explicit request — "moved to the next lead" only makes sense
      // for an OUTBOUND campaign's lead call. Blended campaigns have no
      // leads, and a manually typed number (lead_id 0) isn't a lead
      // either — those just say what happened. Read BEFORE the state
      // below is cleared (this handler always sees the latest call/lead
      // — see useDialerSocketMessages).
      const endedCampaignId = call && call.callId === message.callId ? call.campaignId : null;
      const endedCampaignType = myCampaigns.find((c) => c.campaign_id === endedCampaignId)?.campaign_type;
      const wasLeadCall = Boolean(lead && Number(lead.lead_id) !== 0);
      const nextLeadSuffix = endedCampaignType === "OUTBOUND" && wasLeadCall ? " — moved to the next lead." : ".";

      setCall((prev) => (prev && prev.callId === message.callId ? null : prev));
      setLead((prev) => (prev ? null : prev));
      setDisposition("");
      setComments("");
      setCallbackAt("");
      setSetNotReadyAfterSave(false);
      setManualCallbackAfterSave(false);
      setCallLogVersion((v) => v + 1);
      refreshAfterCall();

      const label =
        message.outcome === "machine"
          ? "Answering machine detected"
          : message.outcome === "busy"
            ? "Line was busy"
            : "No answer";
      setAutoResolvedNotice(label + nextLeadSuffix);
    }

    if (message.type === "inboundCall") {
      setInboundCall((prev) => {
        // A brand new call starting (no previous call, previous one was
        // already fully finalized, OR this message is for a DIFFERENT
        // callId than whatever we were tracking — v2's multi-call
        // rebuild means an agent could in principle see a stale "ended"
        // message for a just-finalized call arrive right as a new one
        // starts) — reset the intake form fields.
        if (!prev || prev.callId !== message.callId) {
          setInboundFirstName("");
          setInboundLastName("");
          setInboundComments("");
          setInboundDisposition("");
          setInboundCallbackAt("");
        }

        // Per explicit request — a short, agent-only beep the moment
        // the call actually connects. Checked against the PREVIOUS
        // status specifically, not just "is it agent_connected now",
        // so this fires exactly once at the real transition — not on
        // every subsequent WS message that happens to arrive while
        // already connected (e.g. an onHold toggle).
        if (prev?.status !== "agent_connected" && message.status === "agent_connected") {
          playConnectedBeep(phone.getOutputSinkId());
        }

        return {
          callId: message.callId,
          status: message.status,
          room: message.room,
          callerIdNumber: message.callerIdNumber,
          onHold: message.onHold,
          campaignId: message.campaignId,
        };
      });
    }
  });

  // IN_CALL and ON_HOLD always lock the switcher (a call is genuinely
  // active either way — ON_HOLD can now ONLY be reached via the Hold
  // button on a live call, since it's been removed from the manual
  // dropdown options).
  //
  // AFTER_CALL_WORK previously only locked the dropdown when call+lead
  // were both set (outbound-only) — the reasoning at the time claimed
  // "inbound calls have no disposition step at all," which is simply
  // wrong: inbound has its own full disposition form (see
  // getInboundDispositionsForCampaign/handleSaveInboundDisposition
  // below), and inboundCallService.js genuinely does set
  // AFTER_CALL_WORK too. The old narrow condition was a real bug,
  // confirmed live: whenever call/lead happened to be null while
  // status was still genuinely AFTER_CALL_WORK, the dropdown
  // incorrectly unlocked, letting an agent switch status without ever
  // saving a disposition — exactly what the backend's own POST
  // /dialer/status guard (added the same session) was built to
  // prevent, but the frontend wasn't matching that same simple rule.
  const isSystemStatus =
    agentStatus?.status === "IN_CALL" ||
    agentStatus?.status === "ON_HOLD" ||
    agentStatus?.status === "MICROSIP_OUTBOUND" ||
    agentStatus?.status === "AFTER_CALL_WORK";
  const isCallActive = call && call.status !== "ended";
  // Ready or Callback mode — the statuses that may place manual dials and
  // callbacks (the backend's start-call accepts the same two).
  const canPlaceCalls = agentStatus?.status === "READY" || agentStatus?.status === "MANUAL_CALLBACK";

  // Per explicit request — Abandoned & Voicemail only ever has real
  // data for BLENDED campaigns in the first place (a pure OUTBOUND
  // campaign never takes inbound calls at all, so it can never have
  // an abandoned-call or voicemail row against its campaign_id) — so
  // the tab itself is hidden entirely for an Outbound-only context,
  // rather than just showing an empty table. "Outbound-only context"
  // means: a specific campaign is selected via statsCampaignFilter
  // and that ONE campaign is OUTBOUND, OR "All Campaigns" is selected
  // and NONE of this agent's assignments are BLENDED. If a specific
  // BLENDED campaign is selected, or "All" is selected and the agent
  // has at least one BLENDED assignment (even alongside other
  // Outbound ones), the tab stays available.
  const selectedCampaignType = statsCampaignFilter
    ? myCampaigns.find((c) => c.campaign_id === statsCampaignFilter)?.campaign_type
    : null;
  const showAbandonedVoicemailTab = statsCampaignFilter
    ? selectedCampaignType === "BLENDED"
    : myCampaigns.some((c) => c.campaign_type === "BLENDED");

  // If the tab becomes unavailable while it's the active one (e.g. the
  // agent switches the Stats/Call Log filter from a Blended campaign
  // to an Outbound one), fall back to Call Logs rather than leaving
  // the view stuck on a tab that's no longer rendered anywhere.
  useEffect(() => {
    if (!showAbandonedVoicemailTab && callLogTab === "abandonedVoicemail") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional: falling back to a still-available tab when the current one disappears, not a data fetch, but the same legitimate "synchronize on a specific change" case.
      setCallLogTab("callLog");
    }
  }, [showAbandonedVoicemailTab, callLogTab]);

  async function handleStatusSwitch() {
    setError("");
    setBusy(true);
    try {
      const data = await api.setStatus(statusDraft, workingCampaigns[0]?.campaign_id);
      setAgentStatus(data.status);
      baseElapsedRef.current = data.status.elapsedSeconds;
      baseAtRef.current = Date.now();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleDialNext() {
    setError("");
    setBusy(true);
    try {
      const leadData = await api.nextLead(outboundCampaign.campaign_id);
      setLead(leadData.lead);

      const callData = await api.startCall(
        outboundCampaign.campaign_id,
        leadData.lead.lead_id,
        leadData.lead.phone_number,
        leadData.lead
      );
      // campaignId stored directly on the call now, per explicit
      // request — disposition options (and the saved log row) use
      // THIS call's own campaign, not any page-level "current
      // campaign" concept, which no longer exists.
      setCall({
        callId: callData.callId,
        room: callData.room,
        status: "ringing_agent",
        callType: "REGULAR",
        campaignId: outboundCampaign.campaign_id,
      });
    } catch (err) {
      // REAL BUG FIX: when the lead pool is genuinely exhausted, the
      // backend correctly returns 404 ("No eligible leads found for
      // this campaign right now") — but nothing here used to update
      // `hasLeads`, so the auto-dial effect (which gates on hasLeads)
      // kept seeing it as still true and immediately retried the exact
      // same failing call, forever, in a tight loop — confirmed live:
      // hundreds of identical 404s per second flooding the console.
      // Now explicitly detects this case (status 404) and flips
      // hasLeads to false, which the auto-dial effect's own guard
      // (`if (!hasLeads) return;`) then correctly respects — stopping
      // the loop and showing a calm, expected message instead of a
      // scary red error banner.
      if (err.code === "CALL_IN_PROGRESS") {
        // The backend already has a call for this agent (e.g. started
        // from another Dialer tab) — show that call here instead of
        // the lead this attempt just pulled.
        setLead(null);
        api
          .getCurrentCall()
          .then((data) => {
            if (data.call) {
              setCall(data.call);
              setLead(data.call.lead || null);
            }
          })
          .catch(() => {});
      } else if (err.code === "LEAD_DIALING_PAUSED") {
        // Paused by an admin — stop cleanly (no retry loop); the no-leads
        // re-check and the leadDialingChanged message pick it back up.
        setHasLeads(false);
        setLeadDialingPaused(true);
      } else if (err.code === "INBOUND_WAITING") {
        // Not an error — an inbound caller goes first, and no lead was
        // used up. Auto Dial resumes once the hold below lapses.
        setAutoResolvedNotice(err.message);
        setInboundWaitingHold(true);
      } else if (err.status === 404) {
        setHasLeads(false);
      } else if (err.status === 403) {
        // Outside this campaign's configured calling hours — same
        // "stop cleanly, don't retry in a loop" treatment as the
        // no-leads case, just a different underlying reason.
        setHasLeads(false);
        setError(err.message);
      } else if (/agent leg/i.test(err.message)) {
        // Asterisk couldn't ring the agent's own phone — wait before Auto
        // Dial tries again instead of retrying in a tight loop.
        setAgentLegFailedHold(true);
        setError(`${err.message} Auto Dial will try again in 10 seconds.`);
      } else {
        setError(err.message);
      }
    } finally {
      setBusy(false);
    }
  }

  // AUTO-DIAL TRIGGER — per explicit request: campaigns set to Auto
  // Dial (outboundCampaign.dial_method === "RATIO", see
  // campaignRoutes.js's AUTO -> RATIO mapping) should dial
  // automatically the moment the
  // agent is READY, rather than requiring a manual "Dial Next Number"
  // click. Deliberately reuses the EXACT same condition that already
  // governs whether that button renders at all (READY, no active
  // call, hasLeads) — see the JSX below — so this can never fire in a
  // state where the button itself wouldn't have been clickable.
  //
  // This is NOT the full auto-dial engine (no ratio/pacing across
  // multiple agents, no dialing ahead of agent availability) — it's
  // the simpler "auto-advance instead of manual click" behavior this
  // specific request describes. Calling hours / max-attempt caps from
  // the Autodial Rules admin section aren't enforced here yet either —
  // those still require the actual engine (a separate, future build)
  // to read and apply them; this only removes the manual button click.
  //
  // autoDialInFlightRef guards against any brief double-fire from
  // React re-running this effect while handleDialNext's own async work
  // is still settling — busy alone isn't quite enough since state
  // updates aren't synchronous.
  const autoDialInFlightRef = useRef(false);

  useEffect(() => {
    const isAutoDialCampaign = outboundCampaign?.dial_method === "RATIO";
    if (!isAutoDialCampaign) return;
    if (outboundCampaign?.campaign_type === "BLENDED") return; // Blended campaigns never have leads by design
    if (agentStatus?.status !== "READY") return;
    if (call) return;
    if (!hasLeads) return;
    if (busy) return;
    if (inboundWaitingHold) return;
    // Every extension is a browser (JsSIP) phone — Asterisk can't ring the
    // agent until it has registered, so don't pull a lead before then
    // (MiniPhone's manual dial already has the same rule).
    if (!phone.registered) return;
    if (agentLegFailedHold) return;
    if (autoDialInFlightRef.current) return;

    autoDialInFlightRef.current = true;
    handleDialNext().finally(() => {
      autoDialInFlightRef.current = false;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outboundCampaign, agentStatus, call, hasLeads, busy, inboundWaitingHold, phone.registered, agentLegFailedHold]);

  // Callback: reuses the same startCall path as "Dial Next Number" but
  // skips getNextLead entirely — the row from Call Logs already has
  // everything needed. Outbound-sourced rows carry a real lead_id
  // (added to getCallLog specifically for this), so their disposition
  // still updates vicidial_list correctly; inbound-sourced rows have
  // no real lead at all, so lead_id falls back to 0 (a harmless no-op
  // for that UPDATE).
  async function handleCallBack(row) {
    if (!canPlaceCalls) {
      setError("You must be Ready or in Callback to place a callback.");
      return;
    }
    // Calling from Callback mode — pre-tick "Switch to Callback after
    // saving" so the agent stays in Callback mode between callbacks.
    if (agentStatus?.status === "MANUAL_CALLBACK") setManualCallbackAfterSave(true);
    if (call || inboundCall) {
      setError("You're already on a call.");
      return;
    }
    // Per explicit request — a callback always uses the campaign the
    // ORIGINAL call came from (row.campaign_id, added specifically for
    // this to getCallLog's SELECT — see dialerService.js). Never a
    // popup here, unlike manual dial below — there's nothing to ask,
    // the right campaign is already on file.
    if (!row.campaign_id) {
      setError("This call log entry has no campaign on file — can't determine where to call it back from.");
      return;
    }

    setError("");
    setBusy(true);
    try {
      const callbackLead = {
        lead_id: row.lead_id || 0,
        first_name: row.first_name,
        last_name: row.last_name,
        // Prefers callback_number when present — trunk-line calls show
        // the TRUNK's own Caller ID in phone_number, not the actual
        // customer's, so callback_number (manually entered by the
        // agent during disposition) is the reliable one to actually
        // dial for a callback. Falls back to phone_number for rows
        // that never had a callback_number recorded (outbound-sourced
        // rows, or calls predating this field).
        phone_number: row.callback_number || row.phone_number,
      };
      setLead(callbackLead);

      const callData = await api.startCall(
        row.campaign_id,
        callbackLead.lead_id,
        callbackLead.phone_number,
        callbackLead,
        "CALLBACK"
      );
      setCall({
        callId: callData.callId,
        room: callData.room,
        status: "ringing_agent",
        callType: "CALLBACK",
        campaignId: row.campaign_id,
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // NEW — per explicit request: clicking "Callback" on an Abandoned &
  // Voicemail row places a REAL call, exactly like handleCallBack
  // right above (Call Log's own, pre-existing callback feature) — the
  // only real difference is the source data shape (an abandoned/
  // voicemail row, not a call-log row) and that this also remembers
  // WHICH row this callback came from (callbackSourceType/
  // callbackSourceId on call state), so that whatever disposition the
  // agent picks on the NORMAL post-call disposition form gets
  // recorded on that row's own status too — see handleSaveDisposition
  // below and dialerRoutes.js's POST /dialer/disposition/:callId.
  async function handleAbandonedVoicemailCallback(row) {
    if (!canPlaceCalls) {
      setError("You must be Ready or in Callback to place a callback.");
      return;
    }
    if (agentStatus?.status === "MANUAL_CALLBACK") setManualCallbackAfterSave(true);
    if (call || inboundCall) {
      setError("You're already on a call.");
      return;
    }
    if (!row.campaignId) {
      setError("This entry has no campaign on file — can't determine where to call it back from.");
      return;
    }

    setError("");
    setBusy(true);
    try {
      const callbackLead = {
        lead_id: 0,
        first_name: "",
        last_name: "",
        phone_number: row.callerIdNumber,
      };
      setLead(callbackLead);

      const callData = await api.startCall(
        row.campaignId,
        callbackLead.lead_id,
        callbackLead.phone_number,
        callbackLead,
        "CALLBACK"
      );
      setCall({
        callId: callData.callId,
        room: callData.room,
        status: "ringing_agent",
        callType: "CALLBACK",
        campaignId: row.campaignId,
        callbackSourceType: row.type,
        callbackSourceId: row.type === "voicemail" ? row.voicemailLogId : row.abandonedCallLogId,
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // Shared by both the direct (single-campaign) path and the popup's
  // confirm handler below — the actual dial only ever happens here,
  // once a campaign is genuinely known one way or another.
  async function placeManualDial(campaignId, phoneNumber, dialExtension) {
    setError("");
    setBusy(true);
    try {
      const manualLead = { lead_id: 0, first_name: "", last_name: "", phone_number: phoneNumber };
      setLead(manualLead);

      const callData = await api.startCall(campaignId, 0, phoneNumber, manualLead, "REGULAR", dialExtension);
      setCall({
        callId: callData.callId,
        room: callData.room,
        status: "ringing_agent",
        callType: "REGULAR",
        campaignId,
        dialExtension: dialExtension || "",
      });
    } catch (err) {
      // The call never started — don't leave the failed number sitting
      // in Contact Details as if it were the current contact.
      setLead(null);
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // Manual dial (from MiniPhone's number field). UPDATED, per explicit
  // request: while working a single campaign, dials immediately
  // exactly as before — no change for the common case. While working
  // 2+ BLENDED campaigns at once, instead of refusing outright, opens
  // a small "Call from which campaign?" popup (see the JSX near the
  // bottom of this file) and defers the actual dial to
  // handleConfirmManualDialCampaign below, once the agent picks one.
  // dialExtension (optional) — the part after the comma in MiniPhone's
  // display ("5551234567,101"), auto-dialed by the backend once the call
  // is answered (see dialerService.runAutoDtmf).
  async function handleManualDial(phoneNumber, dialExtension) {
    if (!canPlaceCalls) {
      setError("You must be Ready or in Callback to place a call.");
      return;
    }
    if (agentStatus?.status === "MANUAL_CALLBACK") setManualCallbackAfterSave(true);
    if (call || inboundCall) {
      setError("You're already on a call.");
      return;
    }
    if (pendingManualDialNumber) return; // popup already open for a previous attempt

    // NEW — per explicit request: block a manual dial outright if this
    // exact number already has a pending callback logged in Abandoned
    // & Voicemail, rather than letting the agent place an untracked
    // second call to the same person. Deliberately fails OPEN (lets
    // the call through) if this check itself errors — a transient
    // failure here shouldn't block the agent's actual job.
    try {
      const { pending } = await api.checkCallbackPending(phoneNumber);
      if (pending) {
        const key =
          pending.type === "voicemail" ? `voicemail-${pending.voicemailLogId}` : `abandoned-${pending.abandonedCallLogId}`;
        setCallbackBlockKey(key);
        setShowCallbackBlockModal(true);
        return;
      }
    } catch (err) {
      console.error("checkCallbackPending failed:", err.message);
    }

    // Only a single working campaign is unambiguous — with an outbound +
    // blended mix, the agent picks which campaign the call belongs to.
    if (workingCampaigns.length === 1) {
      placeManualDial(workingCampaigns[0].campaign_id, phoneNumber, dialExtension);
      return;
    }

    if (workingCampaigns.length > 1) {
      setPendingManualDialExtension(dialExtension || "");
      setPendingManualDialNumber(phoneNumber);
      return;
    }

    setError("No working campaign selected — please select a campaign first.");
  }

  function handleDismissCallbackBlock() {
    setShowCallbackBlockModal(false);
    setCallLogTab("abandonedVoicemail");
    setShowHistoryCompact(true); // the row it points to must actually be visible in the compact layout too
  }

  function handleConfirmManualDialCampaign(campaignId) {
    const phoneNumber = pendingManualDialNumber;
    setPendingManualDialNumber(null);
    if (phoneNumber) placeManualDial(campaignId, phoneNumber, pendingManualDialExtension);
  }

  function handleCancelManualDialCampaign() {
    setPendingManualDialNumber(null);
  }

  // Blind Transfer — acts on whichever call (outbound or inbound) is
  // currently live; the backend figures out which one via
  // resolveActiveRoom(), so nothing here needs to know or care which
  // direction the active call is. Errors are intentionally NOT caught
  // here — MiniPhone owns its own busy/error state for this action and
  // needs the rejection to reach it.
  //
  // handleConferenceAdd (its sibling, calling api.conferenceAdd) was
  // removed here as genuinely dead code — no button/prop anywhere
  // ever called it (confirmed via search across MiniPhone.jsx). The
  // backend's own conferenceAdd endpoint is unaffected; only this
  // unused frontend wrapper is gone.
  function handleTransferBlind(target, isExtension) {
    return api.transferBlind(target, isExtension);
  }

  // Same pass-through pattern as Conference/Transfer above — MiniPhone
  // owns its own busy/error state for these, errors intentionally
  // reach it uncaught.
  function handleStartLineTwo(target, isExtension, dialExtension) {
    return api.startLineTwo(target, isExtension, dialExtension);
  }

  function handleCompleteLineTwo(action) {
    return api.completeLineTwo(action);
  }

  function handleCancelLineTwo() {
    return api.cancelLineTwo();
  }

  function handleSwitchLine(line) {
    return api.switchLine(line);
  }

  function handleGetLineTwoStatus() {
    return api.getLineTwoStatus();
  }

  function handleHoldLineTwo() {
    return api.holdLineTwo();
  }

  function handleUnholdLineTwo() {
    return api.unholdLineTwo();
  }

  async function handleToggleHold() {
    if (!call) return;
    setError("");
    setBusy(true);
    try {
      const data = call.onHold ? await api.unholdCall(call.callId) : await api.holdCall(call.callId);
      setCall((prev) => ({ ...prev, onHold: data.status.onHold }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleInboundHold() {
    if (!inboundCall) return;
    setError("");
    setBusy(true);
    try {
      const data = inboundCall.onHold
        ? await api.unholdInbound(inboundCall.callId)
        : await api.holdInbound(inboundCall.callId);
      setInboundCall((prev) => ({ ...prev, onHold: data.status.onHold }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // In-call keypad (DTMF) — outbound only, for entering an extension /
  // navigating an IVR on the number the agent dialed. Errors are left
  // to MiniPhone to show next to the keypad itself.
  function handleSendDtmf(digits) {
    return api.sendDtmf(call.callId, digits);
  }

  // Line 2's keypad — works whether Line 1 is inbound or outbound, since
  // it targets the Line 2 party (resolved server-side from the session).
  function handleSendLineTwoDtmf(digits) {
    return api.sendLineTwoDtmf(digits);
  }

  // Unified hold toggle for MiniPhone — picks whichever call (outbound
  // or inbound) is actually active, same "MiniPhone doesn't need to
  // know which direction" pattern already used for Conference/Transfer.
  function handlePhoneToggleHold() {
    if (call) return handleToggleHold();
    if (inboundCall) return handleToggleInboundHold();
  }

  // Unified hang-up for MiniPhone — calling api.endCall/endInboundCall
  // (not just JsSIP's own phone.hangup()) is REQUIRED, not optional:
  // those backend functions hang up BOTH the customer's and the
  // agent's channel via AMI AND explicitly trigger markCallEnded (the
  // thing that actually sets AFTER_CALL_WORK). JsSIP's hangup() alone
  // only ever touches the agent's own leg locally — it never reaches
  // any of that. This was a real, confirmed regression from removing
  // the old explicit End Call button: agent-initiated hangups stopped
  // ending the call/triggering disposition at all, only the far end
  // hanging up still worked (since THAT path is driven by AMI Hangup/
  // ConfbridgeLeave events on the customer channel, untouched by this
  // bug). MiniPhone's own phone.hangup() still runs too, right after —
  // harmless once the channel's already being torn down by AMI, and
  // keeps JsSIP's local session state consistent immediately rather
  // than waiting on the round-trip.
  function handlePhoneHangUp() {
    if (call) {
      api.endCall(call.callId).catch((err) => setError(err.message));
    } else if (inboundCall) {
      api.endInboundCall(inboundCall.callId).catch((err) => setError(err.message));
    }
  }

  const commentsMissing = !comments.trim();
  const callbackMissing = disposition === "CALLBACK" && !callbackAt;
  const saveDisabled = !disposition || commentsMissing || callbackMissing || busy;

  async function handleSaveDisposition(e) {
    e.preventDefault();
    if (saveDisabled || !call || !lead) return;

    setError("");
    setBusy(true);
    try {
      await api.saveDisposition(call.callId, {
        campaignId: call.campaignId,
        leadId: lead.lead_id,
        phoneNumber: lead.phone_number,
        firstName: lead.first_name,
        lastName: lead.last_name,
        room: call.room,
        disposition,
        comments: comments.trim(),
        callbackAt: disposition === "CALLBACK" ? callbackAt : undefined,
        setNotReady: setNotReadyAfterSave,
        setManualCallback: manualCallbackAfterSave,
        // NEW — per explicit request: when this call originated from
        // clicking "Callback" on an Abandoned & Voicemail row (see
        // handleAbandonedVoicemailCallback above), this disposition is
        // what gets recorded on that row's own status server-side.
        // Undefined for every other call (manual dial, Dial Next,
        // Call Log's own callback) — dialerRoutes.js only acts on
        // this when both fields are actually present.
        callbackSourceType: call.callbackSourceType,
        callbackSourceId: call.callbackSourceId,
        dispositionLabel: dispositionLabel(disposition),
      });

      setLead(null);
      setCall(null);
      setDisposition("");
      setComments("");
      setCallbackAt("");
      setSetNotReadyAfterSave(false);
      setManualCallbackAfterSave(false);
      setCallLogVersion((v) => v + 1);
      refreshAfterCall();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const inboundCommentsMissing = !inboundComments.trim();
  const inboundCallbackMissing = inboundDisposition === "CALLBACK_REQUESTED" && !inboundCallbackAt;
  const inboundSaveDisabled =
    !inboundDisposition || inboundCommentsMissing || inboundCallbackMissing || busy;

  async function handleSaveInboundDisposition(e) {
    e.preventDefault();
    if (inboundSaveDisabled) return;

    setError("");
    setBusy(true);
    try {
      await api.saveInboundDisposition({
        callId: inboundCall?.callId,
        callerIdNumber: inboundCall?.callerIdNumber,
        firstName: inboundFirstName,
        lastName: inboundLastName,
        comments: inboundComments.trim(),
        disposition: inboundDisposition,
        callbackAt: inboundDisposition === "CALLBACK_REQUESTED" ? inboundCallbackAt : undefined,
        callbackNumber: inboundCallbackNumber.trim() || undefined,
        setNotReady: inboundSetNotReady,
        setManualCallback: inboundManualCallback,
      });

      setInboundCall(null);
      setInboundFirstName("");
      setInboundLastName("");
      setInboundComments("");
      setInboundCallbackNumber("");
      setInboundDisposition("");
      setInboundCallbackAt("");
      setInboundSetNotReady(false);
      setInboundManualCallback(false);
      setCallLogVersion((v) => v + 1);
      refreshAfterCall();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function handleChangeCampaign() {
    // Defense-in-depth, per explicit request — mirrors the button's
    // own disabled condition below. The button itself is the primary
    // guard; this just prevents the same action if somehow triggered
    // another way (e.g. dev tools) while not actually Not Ready.
    if (isCallActive || agentStatus?.status !== "NOT_READY") return;
    // Both cleared, even though this page no longer READS either —
    // CampaignSelectPage.jsx still writes both for backward
    // compatibility with anything else that might read them, so both
    // get cleaned up together here.
    localStorage.removeItem("cmx_dialer_campaign");
    localStorage.removeItem("cmx_dialer_working_campaigns");
    navigate("/select-campaign");
  }

  // Cross-app handoff to cmx_scn_suite's inbound screening form —
  // BSMSC-campaign-specific, so this generates a fresh, single-use
  // code and opens the screening app in a new tab with it, rather than
  // requiring the agent to log into a second app. See
  // crossAppHandoffService.js/crossAppRoutes.js for the actual
  // exchange this code enables on the other end.
  const SCREENING_APP_URL = "https://scnsuite.cmxinnovations.com";

  // Flagged unused only because the button that calls this is itself
  // temporarily commented out just below (see that comment for why) —
  // kept here, not deleted, since it's meant to come back once the
  // other side's config is fixed, not rewritten from scratch then.
  // eslint-disable-next-line no-unused-vars
  async function handleOpenScreeningForm() {
    setError("");
    try {
      const data = await api.getScreeningHandoffCode();
      window.open(`${SCREENING_APP_URL}/inbound-screening?code=${data.code}`, "_blank", "noopener,noreferrer");
    } catch (err) {
      setError(err.message);
    }
  }

  const statusLabel = agentStatus ? STATUS_LABELS[agentStatus.status] : "—";

  // UPDATED — Dialer Page is now restricted to agent/supervisor/
  // training_quality per the finished access-level matrix.
  // account_manager/wfm/admin no longer land here at all, even if
  // they happen to have a phone extension bound — those three roles
  // don't include Dialer Page access per the spec as given. Placed
  // after all hooks above (React rules — hooks must run unconditionally
  // every render) but before the phone-extension check below, same
  // pattern as LiveStatusDashboard.jsx's own role guard.
  if (agent && !["agent", "supervisor", "training_quality"].includes(agent.accessLevel)) {
    return <Navigate to="/" replace />;
  }

  if (!agent.extension) {
    return (
      <>
        <Header />
        <div className="page-content">
          <div className="card">
            <p>Your account has no phone extension assigned — the dialer isn't available for this account.</p>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <Header agentStatus={agentStatus?.status} />
      <div className="page-content page-content-wide">
        <div className="dialer-topbar">
          <div>
            {/* REMOVED, per explicit request — the old single "Main
                Campaign" header (campaign.campaign_name, sourced from
                localStorage) is retired. The badge row below is now
                the ONLY campaign display, for both single- and
                multi-campaign agents alike — always shown whenever
                there's at least one working campaign, not just when
                there's more than one. */}
            <h2 style={{ marginBottom: 4 }}>Dialer</h2>
            {/* Bolds/highlights whichever campaign an active inbound
                call actually came from (inboundCall.campaignId — see
                inboundCallService.js's broadcastInboundStatus), so the
                agent knows at a glance which campaign's call they're
                about to answer. */}
            {workingCampaigns.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
                {workingCampaigns.map((c) => {
                  const isActiveCallCampaign = Boolean(inboundCall) && inboundCall.campaignId === c.campaign_id;
                  return (
                    <span
                      key={c.campaign_id}
                      className={isActiveCallCampaign ? "badge campaign-badge-active" : "badge campaign-badge"}
                    >
                      {c.campaign_name}
                    </span>
                  );
                })}
              </div>
            )}
            {myCampaignCount >= 2 && (
              <button
                type="button"
                className="link"
                style={{ padding: 0 }}
                onClick={handleChangeCampaign}
                // Per explicit request — only allow switching campaigns
                // while specifically Not Ready, not just "no active
                // call." Ready/on-hold/ACW/break-type statuses are all
                // still "in service" states; switching mid-shift risks
                // exactly the class of stale-campaign-assignment bug
                // fixed earlier tonight (an agent's related_campaign_id
                // needs to correctly reflect which campaign they're
                // ACTIVELY working, not just what they were last on).
                disabled={isCallActive || agentStatus?.status !== "NOT_READY"}
                title={
                  agentStatus?.status !== "NOT_READY"
                    ? "Set your status to Not Ready before switching campaigns"
                    : undefined
                }
              >
                Change campaign
              </button>
            )}
            {/* TEMPORARILY DISABLED — cmx_scn_suite's cross-app auth
                config isn't correct yet on their end (ORIGIN_APP_VERIFY_URL
                pointing at the wrong server/path, secret needs
                confirming). Re-enable once that's fixed — see Phase 7
                doc, targeted for Monday.
            {workingCampaigns.length === 1 && workingCampaigns[0].campaign_id === "CMXBSMSC" && (
              <button
                type="button"
                className="button-secondary"
                style={{ marginLeft: 12 }}
                onClick={handleOpenScreeningForm}
              >
                Open Screening Form
              </button>

            )}
            */}
          </div>
        </div>

        {error && <div className="error">{error}</div>}
        {autoResolvedNotice && <div className="badge">{autoResolvedNotice}</div>}

        <div className="dialer-layout">
          <div className="dialer-main">
            <div className="card status-bar">
              <div>
                <span className="badge">{statusLabel}</span>
                <span
                  className="status-elapsed"
                  style={{
                    color: durationColorFor(agentStatus?.status, elapsedSeconds),
                    fontWeight: durationColorFor(agentStatus?.status, elapsedSeconds) ? 700 : undefined,
                  }}
                >
                  {formatDuration(elapsedSeconds)}
                </span>
              </div>

              <div className="status-switcher">
                <select
                  value={statusDraft}
                  onChange={(e) => setStatusDraft(e.target.value)}
                  disabled={isSystemStatus || busy}
                >
                  {MANUAL_STATUSES.map((s) => (
                    <option key={s.value} value={s.value}>
                      {s.label}
                    </option>
                  ))}
                </select>
                <button
                  className="button-secondary"
                  onClick={handleStatusSwitch}
                  disabled={isSystemStatus || busy || statusDraft === agentStatus?.status}
                >
                  →
                </button>
              </div>
            </div>

            {/* All phone/JsSIP logic now lives in MiniPhone — DialerPage
                supplies agent status (for auto-answer gating) and the
                handlers for manual dial / conference / transfer, which
                all need campaign/call context that lives here, not in
                MiniPhone. Moved here from the top of the page, where
                Stats used to be — swapped per redesign request. */}
            <MiniPhone
              agentStatus={agentStatus?.status}
              hasActiveCall={Boolean(call || inboundCall)}
              campaignId={call?.campaignId || inboundCall?.campaignId || outboundCampaign?.campaign_id}
              canHold={Boolean(
                (call && call.status === "customer_connected") ||
                  (inboundCall && inboundCall.status === "agent_connected")
              )}
              onHold={Boolean(call?.onHold || inboundCall?.onHold)}
              onToggleHold={handlePhoneToggleHold}
              canSendDtmf={Boolean(call && call.status === "customer_connected" && !call.onHold)}
              onSendDtmf={call ? handleSendDtmf : null}
              onSendLineTwoDtmf={handleSendLineTwoDtmf}
              lineOneAutoExt={call?.dialExtension || ""}
              onHangUp={handlePhoneHangUp}
              onManualDial={handleManualDial}
              onTransferBlind={handleTransferBlind}
              onStartLineTwo={handleStartLineTwo}
              onCompleteLineTwo={handleCompleteLineTwo}
              onCancelLineTwo={handleCancelLineTwo}
              onSwitchLine={handleSwitchLine}
              onGetLineTwoStatus={handleGetLineTwoStatus}
              onHoldLineTwo={handleHoldLineTwo}
              onUnholdLineTwo={handleUnholdLineTwo}
            />

        {inboundCall && (
          <div className="card">
            <p>
              <strong>
                {inboundCall.status === "waiting_for_agent" && "Incoming call — waiting for an available agent…"}
                {inboundCall.status === "ringing_agent" && "Incoming call — ringing your phone…"}
                {inboundCall.status === "agent_connected" && "Incoming call connected"}
                {inboundCall.status === "ended" && "Call ended — please complete the details below"}
                {inboundCall.onHold && <span className="badge" style={{ marginLeft: 10 }}>ON HOLD</span>}
              </strong>
            </p>

            {/* Hold moved into MiniPhone (see phone-widget) — End Call
                removed entirely; JsSIP's own Hang Up already tears down
                the agent's leg, which the backend's existing Hangup/
                ConfbridgeLeave handlers already treat identically to
                the old explicit End Call action. */}

            {/* Shown immediately, editable throughout the call so the
                agent can take notes live — not gated behind the call
                having ended. */}
            <div style={{ marginTop: 12 }}>
              <label className="comments-label">Caller ID</label>
              <input type="text" value={inboundCall.callerIdNumber || "Unknown"} readOnly />

              <label className="comments-label">Callback Number</label>
              <input
                type="tel"
                value={inboundCallbackNumber}
                onChange={(e) => setInboundCallbackNumber(e.target.value.replace(/\D/g, "").slice(0, 10))}
                placeholder="10-digit US number, no country code (e.g. 6468016974)"
                maxLength={10}
                inputMode="numeric"
              />

              <label className="comments-label">First Name</label>
              <input
                type="text"
                value={inboundFirstName}
                onChange={(e) => setInboundFirstName(e.target.value)}
              />

              <label className="comments-label">Last Name</label>
              <input
                type="text"
                value={inboundLastName}
                onChange={(e) => setInboundLastName(e.target.value)}
              />

              <label className="comments-label">Comments (required)</label>
              <textarea
                className="comments-textarea"
                value={inboundComments}
                onChange={(e) => setInboundComments(e.target.value)}
                placeholder="What did the caller need?"
                rows={3}
              />
            </div>

            {/* Disposition only appears once the call has actually
                ended — matches outbound's pattern of dispositioning
                after the call, not mid-call. */}
            {inboundCall.status === "ended" && (
              <form onSubmit={handleSaveInboundDisposition} style={{ marginTop: 14 }}>
                <h3 style={{ marginBottom: 8 }}>Disposition</h3>
                {effectiveInboundDispositions(inboundCall?.campaignId).map((d) => (
                  <label key={d.value} className="disposition-row">
                    <input
                      type="radio"
                      name="inboundDisposition"
                      value={d.value}
                      checked={inboundDisposition === d.value}
                      onChange={() => setInboundDisposition(d.value)}
                    />
                    {d.label}
                  </label>
                ))}

                {inboundDisposition === "CALLBACK_REQUESTED" && (
                  <input
                    type="datetime-local"
                    value={inboundCallbackAt}
                    onChange={(e) => setInboundCallbackAt(e.target.value)}
                    required
                    style={{ marginTop: 10 }}
                  />
                )}

                <label className="disposition-row" style={{ marginTop: 10 }}>
                  <input
                    type="checkbox"
                    checked={inboundSetNotReady}
                    onChange={(e) => {
                      setInboundSetNotReady(e.target.checked);
                      if (e.target.checked) setInboundManualCallback(false);
                    }}
                  />
                  Set my status to Not Ready after saving
                </label>
                <label className="disposition-row">
                  <input
                    type="checkbox"
                    checked={inboundManualCallback}
                    onChange={(e) => {
                      setInboundManualCallback(e.target.checked);
                      if (e.target.checked) setInboundSetNotReady(false);
                    }}
                  />
                  Switch to Callback after saving (no auto-dial — manual dials and callbacks only)
                </label>

                <button
                  className="button-secondary"
                  type="submit"
                  style={{ marginTop: 14 }}
                  disabled={inboundSaveDisabled}
                >
                  {busy ? "Saving…" : "Save Disposition"}
                </button>
              </form>
            )}
          </div>
        )}

            {/* Blended campaigns (e.g. CMXBSMSC) never have leads by
                design — they're inbound + Callback only, per explicit
                confirmation. Excluding campaign_type === "BLENDED"
                here so this whole area (button/badge/no-leads message)
                stays hidden for them entirely, rather than showing a
                technically-true-but-meaningless "No leads to dial"
                message on a campaign that was never supposed to have
                any. Also hidden entirely whenever outboundCampaign is
                null (working 2+ blended campaigns at once) — there's
                no single dialing context to speak of in that state. */}
            {(() => {
              if (!outboundCampaign) return null;
              const isBlendedCampaign = outboundCampaign.campaign_type === "BLENDED";
              return (
                <>
                  {agentStatus?.status === "READY" &&
                    !call &&
                    hasLeads &&
                    !isBlendedCampaign &&
                    outboundCampaign.dial_method !== "RATIO" && (
                      <div className="card">
                        <button
                          className="primary"
                          style={{ width: "auto", padding: "10px 24px" }}
                          onClick={handleDialNext}
                          disabled={busy}
                        >
                          {busy ? "Dialing…" : "Dial Next Number"}
                        </button>
                      </div>
                    )}

                  {agentStatus?.status === "READY" &&
                    !call &&
                    hasLeads &&
                    !isBlendedCampaign &&
                    outboundCampaign.dial_method === "RATIO" && (
                      <div className="card">
                        <span className="badge">{busy ? "Dialing…" : "Auto Dial Active"}</span>
                      </div>
                    )}

                  {/* Shown once the lead pool is confirmed exhausted (a
                      real 404 from /dialer/next-lead, not a transient
                      error) — without this, the button/badge above
                      would just vanish with no explanation once
                      hasLeads flips to false. */}
                  {agentStatus?.status === "READY" && !call && !hasLeads && !isBlendedCampaign && (
                    <div className="card">
                      <span className="badge">
                        {leadDialingPaused
                          ? "Lead dialing is paused by an admin — manual dials and callbacks still work."
                          : "No leads to dial — the lead list for this campaign is complete."}
                      </span>
                    </div>
                  )}
                </>
              );
            })()}

            {/* Mobile-only placement: contact details right after the
                dial button, matching the previous single-column order.
                Hidden on wide screens in favor of the sidebar copy
                below (see .contact-mobile-only in theme.css). */}
            {lead && (
              <div className="contact-mobile-only">
                <ContactDetailsCard lead={lead} />
              </div>
            )}

            {call && (
              <div className="card">
                <p>
                  <strong>{CALL_STATUS_LABELS[call.status] || call.status}</strong>
                  {call.onHold && <span className="badge" style={{ marginLeft: 10 }}>ON HOLD</span>}
                </p>
                {/* Hold moved into MiniPhone (see phone-widget) — End
                    Call removed entirely; JsSIP's own Hang Up already
                    tears down the agent's leg, which the backend's
                    existing Hangup/ConfbridgeLeave handlers already
                    treat identically to the old explicit End Call
                    action (same as how ending a call via any physical
                    phone hangup has always worked). */}

                {/* Callback-only, shown immediately (not gated on the
                    call ending) and pre-filled from the Call Logs row
                    that started it — mirrors inbound's "shown
                    immediately, editable throughout the call" intake
                    panel, since a callback's "lead" is often just
                    reconstructed from a call log row (no real address/
                    etc. to show), same reasoning inbound already has no
                    real lead at all. First/Last Name write straight into
                    the SAME `lead` state handleSaveDisposition already
                    reads firstName/lastName from — editing them here
                    needs no backend changes at all, since that payload
                    already existed. Comments reuses the EXACT same
                    `comments` state the post-call disposition form
                    below uses, so anything typed early is still there
                    (not a second, disconnected comments box) once the
                    call ends and that form appears. */}
                {call.callType === "CALLBACK" && isCallActive && (
                  <div style={{ marginTop: 12 }}>
                    <label className="comments-label">Caller ID</label>
                    <input type="text" value={lead?.phone_number || ""} readOnly />

                    <label className="comments-label">First Name</label>
                    <input
                      type="text"
                      value={lead?.first_name || ""}
                      onChange={(e) => setLead((prev) => ({ ...prev, first_name: e.target.value }))}
                    />

                    <label className="comments-label">Last Name</label>
                    <input
                      type="text"
                      value={lead?.last_name || ""}
                      onChange={(e) => setLead((prev) => ({ ...prev, last_name: e.target.value }))}
                    />

                    <label className="comments-label">Comments (required)</label>
                    <textarea
                      className="comments-textarea"
                      value={comments}
                      onChange={(e) => setComments(e.target.value)}
                      placeholder="What's this callback about?"
                      rows={3}
                    />
                  </div>
                )}
              </div>
            )}

            {acwWithoutCall && acwCallLost && (
              <div className="card">
                <h3>Call details unavailable</h3>
                <p style={{ fontSize: 14 }}>
                  The details of your last call were lost (the server was restarted), so there's no disposition to
                  save. Return to Ready to keep working.
                </p>
                <button className="button-secondary" type="button" onClick={handleReturnToReadyAfterLostCall} disabled={busy}>
                  {busy ? "Updating…" : "Return to Ready"}
                </button>
              </div>
            )}

            {/* Also shown for an ended call outside After Call Work — REAL
                BUG FIX, confirmed live 2026-11-28: the agent was left READY
                with an ended call still awaiting its disposition. That call
                blocks every new dial, so gating on ACW alone left no way
                out short of a backend restart. */}
            {(agentStatus?.status === "AFTER_CALL_WORK" || call?.status === "ended") && call && lead && (
              <div className="card">
                <h3>Disposition</h3>
                <form onSubmit={handleSaveDisposition}>
                  {effectiveOutboundDispositions(call?.campaignId).map((d) => (
                    <label key={d.value} className="disposition-row">
                      <input
                        type="radio"
                        name="disposition"
                        value={d.value}
                        checked={disposition === d.value}
                        onChange={() => setDisposition(d.value)}
                      />
                      {d.label}
                    </label>
                  ))}

                  <label className="comments-label">Comments (required)</label>
                  <textarea
                    className="comments-textarea"
                    value={comments}
                    onChange={(e) => setComments(e.target.value)}
                    placeholder="What happened on this call?"
                    rows={3}
                  />

                  {disposition === "CALLBACK" && (
                    <input
                      type="datetime-local"
                      value={callbackAt}
                      onChange={(e) => setCallbackAt(e.target.value)}
                      required
                      style={{ marginTop: 10 }}
                    />
                  )}

                  <label className="disposition-row" style={{ marginTop: 10 }}>
                    <input
                      type="checkbox"
                      checked={setNotReadyAfterSave}
                      onChange={(e) => {
                        setSetNotReadyAfterSave(e.target.checked);
                        if (e.target.checked) setManualCallbackAfterSave(false);
                      }}
                    />
                    Set my status to Not Ready after saving
                  </label>
                  <label className="disposition-row">
                    <input
                      type="checkbox"
                      checked={manualCallbackAfterSave}
                      onChange={(e) => {
                        setManualCallbackAfterSave(e.target.checked);
                        if (e.target.checked) setSetNotReadyAfterSave(false);
                      }}
                    />
                    Switch to Callback after saving (no auto-dial — manual dials and callbacks only)
                  </label>

                  <button
                    className="button-secondary"
                    type="submit"
                    style={{ marginTop: 14 }}
                    disabled={saveDisabled}
                  >
                    {busy ? "Saving…" : "Save Disposition"}
                  </button>
                </form>
              </div>
            )}
          </div>

          <div className="dialer-side">
            {/* Desktop-only placement: top-right. See .contact-desktop-only
                in theme.css — hidden on narrow screens since the mobile
                copy above already covers that case. */}
            {lead && (
              <div className="contact-desktop-only">
                <ContactDetailsCard lead={lead} />
              </div>
            )}

            {/* Stats/Call Log filter — per explicit request, shows
                ALL campaigns this agent has touched today by default
                ("" = All), with this dropdown narrowing both to one
                specific campaign. Options come from myCampaigns (every
                real assignment, not just the currently-selected
                working set) — an agent may have switched their
                working-campaign selection earlier today and still want
                to review that campaign's numbers. */}
            {myCampaigns.length > 1 && (
              <div className="card" style={{ marginBottom: 12 }}>
                <label className="comments-label">Show Stats/Call Log For</label>
                <select value={statsCampaignFilter} onChange={(e) => setStatsCampaignFilter(e.target.value)}>
                  <option value="">All Campaigns</option>
                  {myCampaigns.map((c) => (
                    <option key={c.campaign_id} value={c.campaign_id}>
                      {c.campaign_name} ({c.campaign_id})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Stats moved here per redesign request — right column,
                above Call Logs, each stat as its own card. */}
            <StatsPanel refreshKey={callLogVersion} campaignId={statsCampaignFilter} compact={isCompact} />

            {/* Browser-tab-style switcher between Call Logs and the
                combined Abandoned & Voicemail feed — per explicit
                request, these live in one container rather than two
                always-visible cards. Both tabs share the same
                statsCampaignFilter as StatsPanel above, so switching
                tabs doesn't reset the campaign filter. Per further
                explicit request, the switcher itself (and the second
                tab) only shows for a Blended context — see
                showAbandonedVoicemailTab's own comment above — an
                Outbound-only agent/filter sees just Call Logs, with
                no tab bar at all, same as before this feature existed. */}
            {/* Compact (narrow window) only — history is hidden by
                default there to keep the phone in view; full width
                always shows it. */}
            {isCompact && (
              <button
                type="button"
                className="button-secondary history-toggle"
                onClick={() => setShowHistoryCompact((prev) => !prev)}
                aria-expanded={showHistoryCompact}
              >
                {showHistoryCompact ? "▾ Hide " : "▸ Show "}
                {showAbandonedVoicemailTab ? "Call Logs, Callbacks, Abandoned & Voicemail" : "Call Logs & Callbacks"}
              </button>
            )}

            {(!isCompact || showHistoryCompact) && (
              <>
                <div className="card" style={{ padding: 0, marginBottom: 0 }}>
                  <div style={{ display: "flex", borderBottom: "1px solid #e5e7eb" }}>
                    {[
                      { key: "callLog", label: "Call Logs" },
                      // Per explicit request — callbacks still waiting to be made.
                      { key: "scheduledCallbacks", label: "Scheduled Callbacks" },
                      ...(showAbandonedVoicemailTab ? [{ key: "abandonedVoicemail", label: "Abandoned & Voicemail" }] : []),
                    ].map((tab) => (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => setCallLogTab(tab.key)}
                        style={{
                          flex: 1,
                          padding: "10px 16px",
                          border: "none",
                          background: "transparent",
                          cursor: "pointer",
                          fontWeight: callLogTab === tab.key ? 600 : 400,
                          borderBottom: callLogTab === tab.key ? "2px solid #1e7e34" : "2px solid transparent",
                        }}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                </div>

                {callLogTab === "abandonedVoicemail" && showAbandonedVoicemailTab ? (
                  <AbandonedVoicemailTable
                    campaignId={statsCampaignFilter}
                    highlightKey={callbackBlockKey}
                    onCallback={handleAbandonedVoicemailCallback}
                    refreshKey={callLogVersion}
                    compact={isCompact}
                  />
                ) : callLogTab === "scheduledCallbacks" ? (
                  <ScheduledCallbacksTable
                    refreshKey={callLogVersion}
                    canCallBack={canPlaceCalls && !call && !inboundCall}
                    onCallBack={handleCallBack}
                    compact={isCompact}
                  />
                ) : (
                  <CallLogTable
                    refreshKey={callLogVersion}
                    campaignId={statsCampaignFilter}
                    onCallBack={handleCallBack}
                    canCallBack={canPlaceCalls}
                    compact={isCompact}
                  />
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Per explicit request — manual dial while working 2+ blended
          campaigns needs to ask which one to call from, since there's
          no originating call to infer it from (unlike Callback, which
          never shows this — see handleCallBack). Skipped entirely
          while working a single campaign; see handleManualDial. */}
      {pendingManualDialNumber && (
        <Modal title="Call from which campaign?" onClose={handleCancelManualDialCampaign} width="min(90vw, 420px)">
          <p style={{ fontSize: 14, color: "#667085" }}>
            Calling {pendingManualDialNumber}
            {pendingManualDialExtension && ` ext. ${pendingManualDialExtension}`}
          </p>
          {workingCampaigns.map((c) => (
            <button
              key={c.campaign_id}
              type="button"
              className="button-secondary"
              style={{ display: "block", width: "100%", marginBottom: 8 }}
              onClick={() => handleConfirmManualDialCampaign(c.campaign_id)}
            >
              {c.campaign_name} ({c.campaign_id})
            </button>
          ))}
          <button type="button" className="link" onClick={handleCancelManualDialCampaign}>
            Cancel
          </button>
        </Modal>
      )}

      {/* NEW — per explicit request: blocks a manual dial outright
          when this exact number already has a pending callback logged
          in Abandoned & Voicemail. Dismissing switches to that tab
          (see handleDismissCallbackBlock) — the row itself gets
          highlighted there via callbackBlockKey, passed down as
          AbandonedVoicemailTable's highlightKey prop above. */}
      {showCallbackBlockModal && (
        <Modal title="Pending callback found" onClose={handleDismissCallbackBlock} width="min(90vw, 420px)">
          <p style={{ fontSize: 14, color: "#667085" }}>
            This number already has a pending callback logged in Abandoned & Voicemail. Please initiate the
            callback from there instead of placing a new call.
          </p>
          <button type="button" className="button-secondary" onClick={handleDismissCallbackBlock}>
            Go to Abandoned &amp; Voicemail
          </button>
        </Modal>
      )}
    </>
  );
}
