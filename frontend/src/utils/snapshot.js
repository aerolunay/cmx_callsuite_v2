import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { formatDurationHMS } from "./format";
import { dispositionLabel, inboundDispositionLabel } from "../constants/dispositions";

/*
==================================================
Shared by Reports -> Snapshot (SnapshotPage.jsx, desktop) and its
phone version (MobileSnapshotPage.jsx, /m/snapshot) — same data, same
formatting, same remembered filters, so the two never disagree.
Numbers come from GET /api/admin/reports/snapshot — see
statsService.getCampaignSnapshot for the definitions.
==================================================
*/

export const REPORTS_ROLES = ["supervisor", "account_manager", "wfm", "admin"];
const SELECTION_STORAGE_KEY = "reportsSnapshotCampaigns";
const HIDE_EMPTY_STORAGE_KEY = "reportsSnapshotHideEmpty";

export function todayNY() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

export const fmtPct = (v) => (v === null || v === undefined ? "—" : `${v.toFixed(1)}%`);
export const fmtCount = (v) => (v === null || v === undefined ? "—" : v.toLocaleString());
export const fmtHours = (v) => (v === null || v === undefined ? "—" : v.toFixed(2));
export const fmtSeconds = (v) => (v === null || v === undefined ? "—" : formatDurationHMS(v));
export const fmtAverage = (v) => (v === null || v === undefined ? "—" : v.toFixed(1));

// Auto-detected outcomes that aren't in the agent-facing disposition lists.
const SYSTEM_OUTBOUND_LABELS = {
  MACHINE: "Answering Machine (auto-detected)",
  BUSY: "Busy (auto-detected)",
  NO_ANSWER: "No Answer",
  VOICEMAIL_STANDARD: "Voicemail (Standard)",
  CX_HUNG_UP: "Customer Hung Up",
};
export const outboundLabel = (code) => SYSTEM_OUTBOUND_LABELS[code] || dispositionLabel(code);
export { inboundDispositionLabel };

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

export function formatDateLabel(startDate, endDate) {
  const fmt = (d) => new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  return startDate === endDate ? fmt(startDate) : `${fmt(startDate)} – ${fmt(endDate)}`;
}

export function nowEtLabel(date) {
  return date ? `${date.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })} ET` : "";
}

export function campaignHasActivity(c) {
  return c.totals.totalCalls > 0 || c.totals.inboundOffered > 0 || c.totals.outboundDials > 0;
}

/*
useSnapshotData — the filters (dates default to today, Eastern; campaign
selection and "hide empty" remembered on this browser, every campaign
selected on a first visit) and the snapshot they produce.
*/
export function useSnapshotData(agent) {
  const hasAccess = REPORTS_ROLES.includes(agent?.accessLevel);
  const isUnrestricted = agent?.accessLevel === "admin" || agent?.accessLevel === "wfm";

  const [campaigns, setCampaigns] = useState([]);
  const [selectedIds, setSelectedIds] = useState([]);
  const [startDate, setStartDate] = useState(todayNY());
  const [endDate, setEndDate] = useState(todayNY());
  const [hideEmpty, setHideEmptyState] = useState(() => readStorage(HIDE_EMPTY_STORAGE_KEY, true));
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [loadedAt, setLoadedAt] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const requestIdRef = useRef(0);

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
        if (requestId !== requestIdRef.current) return;
        setSnapshot(data.snapshot);
        setLoadedAt(new Date());
      })
      .catch((err) => {
        if (requestId === requestIdRef.current) setError(err.message);
      })
      .finally(() => {
        if (requestId === requestIdRef.current) setLoading(false);
      });
  }, [hasAccess, selectedIds, startDate, endDate, reloadKey]);

  function updateSelection(ids) {
    setSelectedIds(ids);
    writeStorage(SELECTION_STORAGE_KEY, ids);
  }
  function toggleCampaign(id) {
    updateSelection(selectedIds.includes(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id]);
  }
  function setHideEmpty(value) {
    setHideEmptyState(value);
    writeStorage(HIDE_EMPTY_STORAGE_KEY, value);
  }

  const allSelected = campaigns.length > 0 && selectedIds.length === campaigns.length;
  const shown = (snapshot?.campaigns || []).filter((c) => !hideEmpty || campaignHasActivity(c));
  const hiddenCount = (snapshot?.campaigns.length || 0) - shown.length;

  return {
    hasAccess,
    campaigns,
    selectedIds,
    allSelected,
    updateSelection,
    toggleCampaign,
    selectAll: () => updateSelection(allSelected ? [] : campaigns.map((c) => c.campaign_id)),
    startDate,
    setStartDate,
    endDate,
    setEndDate,
    hideEmpty,
    setHideEmpty,
    snapshot,
    shown,
    hiddenCount,
    loading,
    error,
    loadedAt,
    reload: () => setReloadKey((k) => k + 1),
    dateLabel: formatDateLabel(startDate, endDate),
  };
}
