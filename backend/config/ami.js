"use strict";

const EventEmitter = require("events");
const AsteriskManager = require("asterisk-manager");

const AMI_HOST = process.env.AMI_HOST;
const AMI_PORT = Number(process.env.AMI_PORT || 5038);
const AMI_USER = process.env.AMI_USER;
const AMI_SECRET = process.env.AMI_SECRET;
const AMI_DEBUG = process.env.AMI_DEBUG === "true";

if (!AMI_HOST || !AMI_USER || !AMI_SECRET) {
  throw new Error(
    "Missing AMI configuration. Set AMI_HOST, AMI_USER, and AMI_SECRET in backend/.env."
  );
}

// Everything else in the app talks to THIS emitter, not to the
// asterisk-manager instance directly — keeps the raw AMI event shape
// (and whichever npm package we're using) out of dialerService.js.
//
// CONFIRMED against a real test call on this server (Asterisk 20.x/PJSIP,
// asterisk-manager npm package) on 2026-08-10:
//   - The package's own per-event listeners (ami.on("confbridgejoin", ...))
//     do NOT reliably fire — its instance "emit" is a locked/read-only
//     property, and lowercase event names are wrong anyway.
//   - The ONLY reliable hook is the "managerevent" catch-all. Every real
//     AMI event arrives there with evt.event as the real PascalCase name
//     exactly as Asterisk sends it (e.g. "ConfbridgeJoin", "Hangup").
//   - All other fields are lowercased by the package, INCLUDING hyphenated
//     ones — e.g. evt["cause-txt"], evt.conference (not evt.Conference).
const events = new EventEmitter();

let ami = null;
let connected = false;

// Real, confirmed event names this app cares about (PascalCase, exactly
// as Asterisk emits them — verified against a live test call transcript).
// OriginateResponse added for Conference/Transfer (Phase E) — needed to
// know whether an Originate'd participant actually answered, matched
// via a caller-supplied ActionID. NOT yet confirmed against a real
// test call the way the others above were — same lowercased-field
// caveat applies (evt.actionid, evt.response, evt.channel), but the
// exact shape hasn't been verified live yet.
const TRACKED_EVENTS = new Set([
  "Newchannel",
  "Newstate",
  "ConfbridgeJoin",
  "ConfbridgeLeave",
  "ConfbridgeEnd",
  "Hangup",
  "OriginateResponse",
]);

function connect() {
  ami = new AsteriskManager(AMI_PORT, AMI_HOST, AMI_USER, AMI_SECRET, true);

  // Auto-reconnect on drop, per spec.
  ami.keepConnected();

  ami.on("connect", () => {
    connected = true;
    console.log(`[AMI] Connected to ${AMI_HOST}:${AMI_PORT} as ${AMI_USER}`);
    events.emit("ami:connected");
  });

  ami.on("close", () => {
    connected = false;
    console.warn("[AMI] Connection closed. asterisk-manager will retry via keepConnected().");
    events.emit("ami:disconnected");
  });

  ami.on("error", (err) => {
    console.error("[AMI] Socket error:", err && err.message ? err.message : err);
    events.emit("ami:error", err);
  });

  // The one reliable hook (see comment above). Dispatch by the real
  // evt.event value rather than trusting the package's own named events.
  ami.on("managerevent", (evt) => {
    if (AMI_DEBUG) {
      console.log("[AMI:raw]", evt.event, evt);
    }

    if (TRACKED_EVENTS.has(evt.event)) {
      events.emit(evt.event, evt);
    }
  });
}

function isConnected() {
  return connected;
}

// Promise-based wrapper around AMI actions (Originate, Hangup, etc.)
//
// REAL BUG FIX: the asterisk-manager callback's `err` param only ever
// fires on a connection/protocol-level failure — Asterisk reporting
// that the ACTION ITSELF failed (a completely normal, valid AMI
// response with response: "Error", e.g. "No such conference", "Channel
// not found") comes back through this exact same success-callback path
// with `err` null. Every sendAction() call in this file was silently
// treating "AMI accepted the request over the wire" as "the action
// actually succeeded" — confirmed as the root cause of recordings
// never starting on this server (ConfbridgeStartRecord silently
// failing every single time, 0 of 45 real calls ever producing a
// recording, with zero visibility into why — the only symptom was a
// "recording file not found" error much later, at upload time,
// nowhere near the actual point of failure). Now checks the real
// response content and rejects with Asterisk's own message when it
// reports Error, so every .catch() already written throughout this
// app (dialerService.js, inboundCallService.js, etc.) finally
// surfaces the REAL reason instead of nothing at all.
function sendAction(action) {
  return new Promise((resolve, reject) => {
    if (!connected) {
      return reject(new Error("AMI is not connected."));
    }

    ami.action(action, (err, res) => {
      if (err) return reject(err);
      if (res && res.response === "Error") {
        return reject(new Error(res.message || `AMI action "${action.action}" failed.`));
      }
      resolve(res);
    });
  });
}

function originate(options) {
  return sendAction({ action: "Originate", ...options });
}

// Needed for endCall() per spec — force-hangup a channel (e.g. the agent's
// leg) rather than relying on the agent to hang up their softphone.
// Confirmed necessary: a customer hanging up does NOT close the ConfBridge
// room on its own — the agent's channel stays in it until explicitly ended.
function hangupChannel(channel) {
  return sendAction({ action: "Hangup", channel });
}

// Needed for Hold/Unhold — moves a channel to a different
// context/extension without hanging it up (e.g. out of a ConfBridge
// room into a MOH loop, and back again).
function redirectChannel(channel, { context, exten, priority = 1 }) {
  return sendAction({
    action: "Redirect",
    channel,
    context,
    exten,
    priority,
  });
}

/*
==================================================
playDtmf — NEW, for the in-call keypad
==================================================
Sends one DTMF digit OUT on `channel`, toward whatever that channel is
connected to — used to navigate a called party's IVR / enter an
extension. Deliberately AMI-side rather than JsSIP's own sendDTMF():
the agent's browser leg sits in a ConfBridge room, and ConfBridge
consumes participant DTMF itself (menus) rather than passing it to the
other participants, so tones sent from the browser never reach the
customer at all.

Asterisk's PlayDTMF holds the action open for the tone's duration, so
awaiting each call in turn naturally keeps a multi-digit sequence in
order.
==================================================
*/
function playDtmf(channel, digit, durationMs = 250) {
  return sendAction({ action: "PlayDTMF", channel, digit, duration: durationMs });
}

/*
==================================================
startRecording / stopRecording — NEW
==================================================
ConfbridgeStartRecord/StopRecord record the FULL conference mix (both
legs together) — the whole point, since the recording needs to
capture the actual conversation, not just one side. `recordfile`
should be an ABSOLUTE path with an explicit .wav extension — recording
naming/location is the CALLER's decision (see inboundCallService.js/
dialerService.js), not something baked in here; this function is
deliberately just a thin, dumb wrapper matching the same pattern as
originate()/hangupChannel()/redirectChannel() above.

No stopRecording call is strictly required before a room closes —
Asterisk stops recording automatically when the ConfBridge itself
ends — but calling it explicitly, right when a call is marked ended
(before the room is torn down), guarantees the file is fully flushed
and closed before anything downstream (the S3 upload) tries to read
it, rather than racing a teardown that might still be finishing a
write.
==================================================
*/
function startRecording(conference, recordfile) {
  return sendAction({
    action: "ConfbridgeStartRecord",
    conference,
    recordfile,
  });
}

function stopRecording(conference) {
  return sendAction({
    action: "ConfbridgeStopRecord",
    conference,
  });
}

/*
==================================================
reloadPjsip — NEW
==================================================
Needed for the Phones admin feature — after our own backend regenerates
the phone-wizard PJSIP file (see adminRoutes.js), this actually applies
it. Uses the "Command" action to run the exact same CLI command we've
been running by hand all session ("pjsip reload"), just from Node
instead of an SSH session.
==================================================
*/
function reloadPjsip() {
  return sendAction({ action: "Command", command: "pjsip reload" });
}

/*
==================================================
reloadDialplan — NEW, for Campaigns
==================================================
Same reasoning/pattern as reloadPjsip() above — after our own backend
regenerates the campaign-DID dialplan file (see campaignRoutes.js),
this applies it. "dialplan reload" ONLY reloads extensions.conf (and
anything it #includes) — it does NOT touch pjsip.conf/endpoints/
transports at all, which is exactly why campaign create/update/delete
is safe to do live: it can never disrupt an in-progress call on a
DIFFERENT campaign, or on the shared trunk, the way a pjsip reload
theoretically could if trunk config itself were ever being changed
(which campaign management never does).
==================================================
*/
function reloadDialplan() {
  return sendAction({ action: "Command", command: "dialplan reload" });
}

/*
==================================================
isExpectedAlreadyGoneError
==================================================
Per explicit request — genuinely reduce this noise, not just wave it
away as harmless. Root cause: when a customer or agent hangs up
naturally (their own phone/browser), Asterisk itself tears down that
channel — and once a ConfBridge room empties, the conference dissolves
on its own — BEFORE our own cleanup code (endCall/endInboundCall
etc., triggered by the ConfbridgeLeave/Hangup event that fires as a
RESULT of that same natural hangup) gets a chance to run its own
redundant hangupChannel()/stopRecording() calls. Those calls correctly
fail with these exact two error strings when that's what happened —
expected, not a real problem. Centralized here (not duplicated per
call site) since this is knowledge about what AMI/Asterisk actually
returns, which belongs with the module that talks to it.

Deliberately narrow — matches only these two known, confirmed-benign
messages. Any other error text still gets logged normally by the
caller; this only suppresses the "we tried to clean up something that
was already gone" case specifically.
==================================================
*/
function isExpectedAlreadyGoneError(err) {
  const message = err?.message || "";
  return message.includes("No such channel") || message.includes("No active conferences");
}

/*
==================================================
channelExists — for callCleanupService.js's stale-call self-check
==================================================
AMI "Status" for one channel: "Success" while it exists, "Error: No such
channel" once it's gone (both confirmed on this server). Resolves
true/false only on those definite answers; anything else (AMI down, a
timeout, another error) REJECTS, so a caller can never mistake "couldn't
tell" for "gone" and end a live call.
==================================================
*/
function channelExists(channel) {
  return sendAction({ action: "Status", channel }).then(
    () => true,
    (err) => {
      const message = (err && (err.message || err.Message)) || String(err);
      if (message.includes("No such channel")) return false;
      throw err instanceof Error ? err : new Error(message);
    }
  );
}

connect();

module.exports = {
  events,
  originate,
  hangupChannel,
  redirectChannel,
  playDtmf,
  isConnected,
  startRecording,
  stopRecording,
  reloadPjsip,
  reloadDialplan,
  isExpectedAlreadyGoneError,
  channelExists,
};