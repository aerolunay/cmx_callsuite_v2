"use strict";

const ami = require("../config/ami");
const ws = require("../config/ws");
const dialerService = require("./dialerService");
const inboundCallService = require("./inboundCallService");
const agentStatusService = require("./agentStatusService");
const acwKickService = require("./acwKickService");

/*
==================================================
STUCK / STALE CALL CLEANUP — REAL BUG FIX, 2026-12-14
==================================================
An agent's Dialer showed an inbound call as connected that no longer
existed in Asterisk, and she couldn't do anything: calls live in the
backend's memory (dialerService.js's activeCalls, inboundCallService.js's
inboundCalls), every page load restores them from there, and the only way
to clear one was restarting the backend — dropping every other agent's
live call. Likely cause: a hangup the backend never saw, or a Line 2 whose
state never cleared (while call.lineTwo is set the hangup handlers ignore
the customer's hangup on purpose).

Two fixes here:

1. Self-check (startStaleCallSweep) — every minute, each call the backend
   thinks is connected or waiting is checked against Asterisk. Only when
   EVERY channel the call knows about (agent, customer, Line 2 target,
   Conference/Transfer participants) definitely no longer exists, on two
   checks in a row, and the call is at least two minutes old, is it ended
   — through the normal paths: a call that reached a customer goes to
   After Call Work for its disposition; one that never did is discarded;
   an inbound caller who vanished while waiting is logged as abandoned.
   A failed or uncertain Asterisk check never ends anything (see
   ami.channelExists).
   Second rule: a connected call whose AGENT side is gone while the
   customer's is still up (and no Line 2 target or Conference/Transfer
   participant is on it), for 2+ checks over 2+ minutes, has the
   customer's side hung up — a silent line that never hangs up otherwise
   stays open on the trunk indefinitely (see agentLeftCustomerOnLine).

2. Reconnect Agent (reconnectAgent, admin-only — adminRoutes.js) — clears
   one agent completely: hangs up anything of theirs still in Asterisk,
   ends their calls, logs any that need a disposition as NO_DISPOSITION
   (same as the After Call Work kick), releases them from an inbound ring
   or an outbound dial claim, sets them Not Ready and tells their Dialer
   page to reload — fresh, still logged in.
==================================================
*/

const SWEEP_INTERVAL_MS = 60 * 1000;
const MIN_CALL_AGE_MS = 2 * 60 * 1000;
const STRIKES_TO_END = 2;
// Agent's side gone, customer's still up: how long before the customer is
// hung up. Long enough to ride out a brief network blip.
const AGENT_GONE_GRACE_MS = 2 * 60 * 1000;

// Only connected calls have an agent in them to lose.
const AGENT_GONE_STATUSES = { outbound: "customer_connected", inbound: "agent_connected" };

const OUTBOUND_CHECKED_STATUSES = ["agent_connected", "ringing_customer", "customer_connected"];
const INBOUND_CHECKED_STATUSES = ["agent_connected", "waiting_for_agent"];

const RECONNECT_COMMENT = "No disposition saved — an admin reconnected the agent to clear a stuck call.";

function channelsOf(call) {
  return [call.agentChannel, call.customerChannel, call.lineTwo?.targetChannel, ...(call.extraParticipants || [])].filter(Boolean);
}

// true = every channel is definitely gone; false = at least one exists;
// null = couldn't tell (no channels known, or an Asterisk check failed).
async function allChannelsGone(channels) {
  if (channels.length === 0) return null;
  try {
    for (const channel of channels) {
      if (await ami.channelExists(channel)) return false;
    }
    return true;
  } catch (err) {
    return null;
  }
}

/*
REAL BUG FIX, 2026-12-14 (found investigating the same agent): an
outbound call answered by a silent line that never hangs up stayed open
on the trunk for ~69 hours. The agent's own phone left after a page
reload, but the backend only ends a call when the CUSTOMER's side goes —
and this one never did. Her Dialer kept restoring the call, with no Hang
Up button (that needs the browser phone to be in the call).

true = the agent's channel is definitely gone while the customer's is
still up and nobody else is on the call (no Line 2 target, no
Conference/Transfer participant — a blind transfer deliberately leaves the
customer with a third party). null = not this case, or couldn't tell.
*/
async function agentLeftCustomerOnLine(call, direction) {
  if (call.status !== AGENT_GONE_STATUSES[direction]) return null;
  if (!call.agentChannel || !call.customerChannel) return null;
  try {
    if (await ami.channelExists(call.agentChannel)) return null;
    for (const other of [call.lineTwo?.targetChannel, ...(call.extraParticipants || [])].filter(Boolean)) {
      if (await ami.channelExists(other)) return null;
    }
    return (await ami.channelExists(call.customerChannel)) ? true : null;
  } catch (err) {
    return null;
  }
}

// key -> consecutive "all gone" checks
const strikes = new Map();
// key -> { count, firstSeen } for "agent gone, customer still on the line"
const agentGoneSeen = new Map();
let sweepRunning = false;

async function sweepStaleCalls() {
  if (sweepRunning || !ami.isConnected()) return;
  sweepRunning = true;
  const seen = new Set();
  try {
    const candidates = [
      ...dialerService
        .getAllActiveCalls()
        .filter((c) => OUTBOUND_CHECKED_STATUSES.includes(c.status))
        .map((c) => ({ key: `out:${c.callId}`, call: c, direction: "outbound" })),
      ...inboundCallService
        .getAllInboundCalls()
        .filter((c) => INBOUND_CHECKED_STATUSES.includes(c.status))
        .map((c) => ({ key: `in:${c.callId}`, call: c, direction: "inbound" })),
    ];

    for (const { key, call, direction } of candidates) {
      if (!call.startedAt || Date.now() - new Date(call.startedAt).getTime() < MIN_CALL_AGE_MS) continue;
      seen.add(key);

      const channels = channelsOf(call);
      if ((await allChannelsGone(channels)) !== true) {
        strikes.delete(key);
        await checkAgentGone(key, call, direction);
        continue;
      }
      agentGoneSeen.delete(key);
      const count = (strikes.get(key) || 0) + 1;
      strikes.set(key, count);
      if (count < STRIKES_TO_END) continue;

      strikes.delete(key);
      const agent = call.appUserId || call.connectedAppUserId || call.pendingAppUserId || "none";
      console.warn(
        `[callCleanup] Ending stale ${direction} call ${call.callId} (room ${call.room}, status ${call.status}, agent ${agent}) — none of its channels exist in Asterisk any more: ${channels.join(", ")}`
      );
      try {
        if (direction === "outbound") await dialerService.endStaleCall(call.callId);
        else await inboundCallService.endStaleInboundCall(call.room);
      } catch (err) {
        console.error(`[callCleanup] Failed to end stale ${direction} call ${call.callId}:`, err.message);
      }
    }
  } finally {
    for (const key of strikes.keys()) if (!seen.has(key)) strikes.delete(key);
    for (const key of agentGoneSeen.keys()) if (!seen.has(key)) agentGoneSeen.delete(key);
    sweepRunning = false;
  }
}

// The "agent gone, customer still on the line" half of the sweep. Hangs up
// the customer's side once it's been seen on 2+ checks over at least
// AGENT_GONE_GRACE_MS; the normal hangup handling then ends the call
// (agent to After Call Work). endStale* follows as a backstop in case a
// stale Line 2 marker makes those handlers ignore the hangup.
async function checkAgentGone(key, call, direction) {
  if ((await agentLeftCustomerOnLine(call, direction)) !== true) {
    agentGoneSeen.delete(key);
    return;
  }
  const entry = agentGoneSeen.get(key) || { count: 0, firstSeen: Date.now() };
  entry.count++;
  agentGoneSeen.set(key, entry);
  if (entry.count < STRIKES_TO_END || Date.now() - entry.firstSeen < AGENT_GONE_GRACE_MS) return;

  agentGoneSeen.delete(key);
  const agent = call.appUserId || call.connectedAppUserId || "none";
  console.warn(
    `[callCleanup] Agent ${agent}'s side of ${direction} call ${call.callId} (room ${call.room}) is gone but the customer's (${call.customerChannel}) is still connected — hanging it up.`
  );
  try {
    await ami.hangupChannel(call.customerChannel);
  } catch (err) {
    if (!ami.isExpectedAlreadyGoneError(err)) {
      console.error(`[callCleanup] Failed to hang up ${call.customerChannel}:`, err.message);
      return;
    }
  }
  try {
    if (direction === "outbound") await dialerService.endStaleCall(call.callId);
    else await inboundCallService.endStaleInboundCall(call.room);
  } catch (err) {
    console.error(`[callCleanup] Failed to end ${direction} call ${call.callId} after hanging up the customer:`, err.message);
  }
}

function startStaleCallSweep() {
  setInterval(() => {
    sweepStaleCalls().catch((err) => console.error("[callCleanup] Stale-call sweep failed:", err.message));
  }, SWEEP_INTERVAL_MS);
}

async function hangUp(channel, hungUp) {
  try {
    await ami.hangupChannel(channel);
    hungUp.push(channel);
  } catch (err) {
    if (!ami.isExpectedAlreadyGoneError(err)) {
      console.error(`[callCleanup] Reconnect: failed to hang up ${channel}:`, err.message);
    }
  }
}

/*
Clears every call the backend holds for one agent, then has their Dialer
page reload. Returns a summary for the admin. Safe to run on an agent
with nothing stuck (it just sets them Not Ready and reloads their page).
*/
async function reconnectAgent(appUserId) {
  const summary = { outboundCalls: 0, inboundCalls: 0, channelsHungUp: [], loggedNoDisposition: [], releasedFromRing: false };

  for (const call of dialerService.getAllActiveCalls().filter((c) => c.appUserId === appUserId)) {
    summary.outboundCalls++;
    for (const channel of channelsOf(call)) await hangUp(channel, summary.channelsHungUp);
    if (call.status !== "ended") await dialerService.endStaleCall(call.callId);
  }

  for (const call of inboundCallService.getAllInboundCalls()) {
    if (call.pendingAppUserId === appUserId && call.status === "ringing_agent") {
      // The caller is real and still waiting — only this agent is released.
      summary.releasedFromRing = await inboundCallService.releasePendingAgent(call.room);
      continue;
    }
    if (call.connectedAppUserId !== appUserId) continue;
    summary.inboundCalls++;
    for (const channel of channelsOf(call)) await hangUp(channel, summary.channelsHungUp);
    if (call.status !== "ended") await inboundCallService.endStaleInboundCall(call.room);
  }

  // Calls that reached someone now wait for a disposition the agent won't
  // give — log them (NO_DISPOSITION) and release them, like the ACW kick.
  // Looped: an agent could in principle hold more than one.
  for (let i = 0; i < 5; i++) {
    const closed = await acwKickService.closePendingCallsForKick(appUserId, RECONNECT_COMMENT);
    if (closed.length === 0) break;
    summary.loggedNoDisposition.push(...closed);
  }

  agentStatusService.releaseAgentForOutboundDial(appUserId);

  if (await agentStatusService.getCurrentStatus(appUserId)) {
    await agentStatusService.setStatus(appUserId, "NOT_READY");
  }

  ws.broadcastToUser(appUserId, { type: "forceReconnect", reason: "reconnected_by_admin" });

  console.log(`[callCleanup] Reconnected agent ${appUserId}: ${JSON.stringify(summary)}`);
  return summary;
}

module.exports = { startStaleCallSweep, sweepStaleCalls, reconnectAgent };
