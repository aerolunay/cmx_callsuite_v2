"use strict";

const crypto = require("crypto");
const { DateTime } = require("luxon");
const db = require("../config/db");

/*
==================================================
DAILY CALLER ID ROTATION — QuestBlue campaigns
==================================================
Per explicit request — a campaign on the QuestBlue trunk (CMXCallSuite)
can register up to 10 Caller IDs, and dials out as a different one each
day:
  - each Eastern calendar day uses ONE number, all day (saved in
    cmx_dialer.campaign_caller_id_days, so a restart doesn't change it);
  - it's picked at random from the numbers not used yet in the current
    cycle (cmx_dialer.campaign_caller_ids.used_in_cycle);
  - once every number has been used, a new cycle starts — and its first
    pick is never the number used the day before, so no number runs two
    days in a row (unless the pool has only one number).
A number added mid-cycle joins the current cycle as unused. If today's
number is removed from the pool, the next call picks a new one.

A campaign with an empty pool, or on another trunk (Telpeer sets Caller
ID on its own portal), keeps using vicidial_campaigns.campaign_cid
exactly as before. Picking never blocks a call: any failure falls back
to campaign_cid.

Callbacks: customers call these numbers back, so every pooled number
gets an inbound route that behaves exactly like the campaign's main
Caller ID (campaign_cid) — see getCallbackRoutes() and campaignRoutes.js's
regenerateCampaignDialplanFile().

See sql/013_add_campaign_caller_id_rotation.sql.
==================================================
*/

const QUESTBLUE_TRUNK = "CMXCallSuite";
const MAX_CALLER_IDS = 10;

function easternToday() {
  return DateTime.now().setZone("America/New_York").toISODate();
}

// A Caller ID as the bare 10 digits, or null if it isn't a dialable US
// number (area code and exchange start with 2-9 — same rule as the
// outbound routes, see dialerService.js's isDialablePhoneNumber).
function normalizeCallerId(value) {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? digits : null;
}

// campaignId -> { day, callerId } — callerId null means "no pool, use
// campaign_cid". Saves a DB round trip on every dial; cleared for a
// campaign whenever its pool is saved, and ignored once the day changes.
const todayCache = new Map();
// campaignId -> in-flight pick promise, so simultaneous dials at the
// start of a day share one pick instead of racing.
const inflightPicks = new Map();

async function pickForDay(campaignId, day) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    // Locks this campaign's pool for the pick (InnoDB row locks), so two
    // processes/requests can never pick different numbers for one day.
    const [pool] = await connection.execute(
      `SELECT id, caller_id, used_in_cycle FROM cmx_dialer.campaign_caller_ids WHERE campaign_id = ? ORDER BY id FOR UPDATE`,
      [campaignId]
    );
    if (pool.length === 0) {
      await connection.commit();
      return null;
    }

    const [dayRows] = await connection.execute(
      `SELECT caller_id FROM cmx_dialer.campaign_caller_id_days WHERE campaign_id = ? AND day = ? FOR UPDATE`,
      [campaignId, day]
    );
    const existing = dayRows[0]?.caller_id;
    if (existing && pool.some((p) => p.caller_id === existing)) {
      await connection.commit();
      return existing;
    }

    let candidates = pool.filter((p) => !Number(p.used_in_cycle));
    if (candidates.length === 0) {
      // Every number used — start a new cycle.
      await connection.execute(`UPDATE cmx_dialer.campaign_caller_ids SET used_in_cycle = 0 WHERE campaign_id = ?`, [
        campaignId,
      ]);
      const [lastRows] = await connection.execute(
        `SELECT caller_id FROM cmx_dialer.campaign_caller_id_days WHERE campaign_id = ? AND day < ? ORDER BY day DESC LIMIT 1`,
        [campaignId, day]
      );
      const lastUsed = lastRows[0]?.caller_id;
      candidates = pool.length > 1 && lastUsed ? pool.filter((p) => p.caller_id !== lastUsed) : pool;
      if (candidates.length === 0) candidates = pool;
    }

    const pick = candidates[crypto.randomInt(candidates.length)];
    await connection.execute(`UPDATE cmx_dialer.campaign_caller_ids SET used_in_cycle = 1 WHERE id = ?`, [pick.id]);
    await connection.execute(
      `
        INSERT INTO cmx_dialer.campaign_caller_id_days (campaign_id, day, caller_id) VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE caller_id = VALUES(caller_id)
      `,
      [campaignId, day, pick.caller_id]
    );
    await connection.commit();
    console.log(`[callerIdRotation] ${campaignId} dials out as ${pick.caller_id} on ${day}.`);
    return pick.caller_id;
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }
}

// Today's rotated Caller ID for this campaign, or null when it has no pool.
async function getTodaysCallerId(campaignId) {
  const day = easternToday();
  const cached = todayCache.get(campaignId);
  if (cached && cached.day === day && (!cached.expiresAt || cached.expiresAt > Date.now())) return cached.callerId;

  if (!inflightPicks.has(campaignId)) {
    inflightPicks.set(
      campaignId,
      pickForDay(campaignId, day)
        .then((callerId) => {
          todayCache.set(campaignId, { day, callerId });
          return callerId;
        })
        .finally(() => inflightPicks.delete(campaignId))
    );
  }
  return inflightPicks.get(campaignId);
}

/*
The Caller ID an outbound leg for this campaign should present: today's
rotated number for a QuestBlue campaign with a pool, otherwise the
campaign's own campaign_cid. Pass campaignCid/outboundTrunk when the
caller already has them (saves a query); otherwise they're looked up.
Never throws — a failed pick logs and falls back to campaign_cid.
*/
async function getOutboundCallerId(campaignId, { campaignCid, outboundTrunk } = {}) {
  if (campaignCid === undefined || outboundTrunk === undefined) {
    const [rows] = await db.execute(
      `
        SELECT c.campaign_cid, s.outbound_trunk
        FROM asterisk.vicidial_campaigns c
        LEFT JOIN cmx_dialer.campaign_settings s ON s.campaign_id = c.campaign_id
        WHERE c.campaign_id = ?
      `,
      [campaignId]
    );
    if (campaignCid === undefined) campaignCid = rows[0]?.campaign_cid ?? null;
    if (outboundTrunk === undefined) outboundTrunk = rows[0]?.outbound_trunk ?? null;
  }

  if ((outboundTrunk || QUESTBLUE_TRUNK) !== QUESTBLUE_TRUNK) return campaignCid;

  try {
    return (await getTodaysCallerId(campaignId)) || campaignCid;
  } catch (err) {
    console.error(`[callerIdRotation] Failed to pick today's Caller ID for ${campaignId}, using campaign_cid:`, err.message);
    // Don't retry on every dial — try again in a minute.
    todayCache.set(campaignId, { day: easternToday(), callerId: null, expiresAt: Date.now() + 60000 });
    return campaignCid;
  }
}

/*
Replaces a campaign's pool with `callerIds` (up to 10). Numbers that stay
keep their used-this-cycle flag; new ones join the current cycle unused.
Throws with code INVALID_CALLER_ID for bad input (route returns 400).
*/
async function savePool(campaignId, callerIds) {
  const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_CALLER_ID" });
  if (!Array.isArray(callerIds)) throw invalid("callerIds must be a list.");

  const cleaned = [];
  for (const raw of callerIds) {
    if (String(raw ?? "").trim() === "") continue;
    const number = normalizeCallerId(raw);
    if (!number) throw invalid(`"${raw}" isn't a valid 10-digit US phone number.`);
    if (cleaned.includes(number)) throw invalid(`${number} is listed twice.`);
    cleaned.push(number);
  }
  if (cleaned.length > MAX_CALLER_IDS) throw invalid(`A campaign can have at most ${MAX_CALLER_IDS} Caller IDs.`);

  const [campaignRows] = await db.execute(
    `
      SELECT c.campaign_id, s.outbound_trunk
      FROM asterisk.vicidial_campaigns c
      LEFT JOIN cmx_dialer.campaign_settings s ON s.campaign_id = c.campaign_id
      WHERE c.campaign_id = ?
    `,
    [campaignId]
  );
  if (campaignRows.length === 0) throw invalid(`Campaign ${campaignId} doesn't exist.`);
  if (cleaned.length > 0 && (campaignRows[0].outbound_trunk || QUESTBLUE_TRUNK) !== QUESTBLUE_TRUNK) {
    throw invalid("Caller ID rotation is only available for campaigns on the QuestBlue trunk.");
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [existing] = await connection.execute(
      `SELECT caller_id FROM cmx_dialer.campaign_caller_ids WHERE campaign_id = ? FOR UPDATE`,
      [campaignId]
    );
    const existingSet = new Set(existing.map((r) => r.caller_id));
    const removed = [...existingSet].filter((n) => !cleaned.includes(n));
    const added = cleaned.filter((n) => !existingSet.has(n));

    if (removed.length > 0) {
      await connection.execute(
        `DELETE FROM cmx_dialer.campaign_caller_ids WHERE campaign_id = ? AND caller_id IN (${removed.map(() => "?").join(",")})`,
        [campaignId, ...removed]
      );
    }
    for (const number of added) {
      await connection.execute(`INSERT INTO cmx_dialer.campaign_caller_ids (campaign_id, caller_id) VALUES (?, ?)`, [
        campaignId,
        number,
      ]);
    }
    await connection.commit();
  } catch (err) {
    await connection.rollback().catch(() => {});
    throw err;
  } finally {
    connection.release();
  }

  todayCache.delete(campaignId);
  return cleaned;
}

/*
Everything the admin editor shows: the pool (with used-this-cycle flags
and where a callback to each number goes), today's number, and the last
14 days of history.
*/
async function getRotationStatus(campaignId) {
  const [campaignRows] = await db.execute(
    `
      SELECT c.campaign_cid, s.outbound_trunk
      FROM asterisk.vicidial_campaigns c
      LEFT JOIN cmx_dialer.campaign_settings s ON s.campaign_id = c.campaign_id
      WHERE c.campaign_id = ?
    `,
    [campaignId]
  );
  const campaignCid = campaignRows[0]?.campaign_cid ?? null;
  const outboundTrunk = campaignRows[0]?.outbound_trunk || QUESTBLUE_TRUNK;
  const isQuestBlue = outboundTrunk === QUESTBLUE_TRUNK;

  const [pool] = await db.execute(
    `SELECT caller_id, used_in_cycle FROM cmx_dialer.campaign_caller_ids WHERE campaign_id = ? ORDER BY id`,
    [campaignId]
  );

  // Today's number — picked now if today's hasn't been yet (it's the
  // number the next call would use anyway).
  const todayCallerId = isQuestBlue && pool.length > 0 ? await getOutboundCallerId(campaignId, { campaignCid, outboundTrunk }) : null;

  const [history] = await db.execute(
    `
      SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, caller_id
      FROM cmx_dialer.campaign_caller_id_days
      WHERE campaign_id = ?
      ORDER BY day DESC
      LIMIT 14
    `,
    [campaignId]
  );

  // Where a callback to each pooled number goes.
  const dids = [...new Set([...pool.map((p) => p.caller_id), campaignCid].filter(Boolean))];
  const routeByDid = new Map();
  if (dids.length > 0) {
    const [routeRows] = await db.execute(
      `
        SELECT d.did_pattern, d.campaign_id
        FROM asterisk.vicidial_inbound_dids d
        JOIN asterisk.vicidial_campaigns c ON c.campaign_id = d.campaign_id
        WHERE d.did_active = 'Y' AND c.active = 'Y' AND d.did_pattern IN (${dids.map(() => "?").join(",")})
      `,
      dids
    );
    for (const r of routeRows) routeByDid.set(r.did_pattern, r.campaign_id);
  }
  const mainRouteCampaignId = campaignCid ? routeByDid.get(campaignCid) || null : null;

  // Re-read the flags after a possible pick above.
  const [freshPool] = await db.execute(
    `SELECT caller_id, used_in_cycle FROM cmx_dialer.campaign_caller_ids WHERE campaign_id = ? ORDER BY id`,
    [campaignId]
  );

  return {
    isQuestBlue,
    outboundTrunk,
    campaignCid,
    maxCallerIds: MAX_CALLER_IDS,
    todayCallerId,
    mainRouteCampaignId,
    callerIds: freshPool.map((p) => ({
      callerId: p.caller_id,
      usedInCycle: Boolean(Number(p.used_in_cycle)),
      // Its own inbound route wins; otherwise it follows the main Caller ID's.
      callbackCampaignId: routeByDid.get(p.caller_id) || mainRouteCampaignId,
      ownRoute: routeByDid.has(p.caller_id),
    })),
    history,
  };
}

/*
Inbound routes for pooled numbers — for campaignRoutes.js's dialplan
file. `routedDids` is every DID that already has its own block in that
file; a pooled number that is one of them keeps its own route. Every
other pooled number hands off to its campaign's main Caller ID block
(campaign_cid), so a callback behaves exactly like one to the main
number. Skipped when the main Caller ID has no route either (callbacks
to it already fail today). A number pooled on several campaigns is
routed once, by the first campaign alphabetically.
Returns [{ did, targetDid, campaignId }].
*/
async function getCallbackRoutes(routedDids) {
  let rows;
  try {
    [rows] = await db.execute(
      `
        SELECT p.caller_id, p.campaign_id, c.campaign_cid
        FROM cmx_dialer.campaign_caller_ids p
        JOIN asterisk.vicidial_campaigns c ON c.campaign_id = p.campaign_id
        LEFT JOIN cmx_dialer.campaign_settings s ON s.campaign_id = p.campaign_id
        WHERE c.active = 'Y' AND COALESCE(s.outbound_trunk, ?) = ?
        ORDER BY p.campaign_id, p.id
      `,
      [QUESTBLUE_TRUNK, QUESTBLUE_TRUNK]
    );
  } catch (err) {
    // sql/013 not applied yet — never let that break the rest of the
    // inbound dialplan, which every campaign save regenerates.
    if (err.code === "ER_NO_SUCH_TABLE") {
      console.error("[callerIdRotation] cmx_dialer.campaign_caller_ids is missing — run sql/013. No rotated-number callback routes written.");
      return [];
    }
    throw err;
  }

  const routes = [];
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.caller_id) || routedDids.has(r.caller_id)) continue;
    if (!r.campaign_cid || !routedDids.has(r.campaign_cid)) continue;
    seen.add(r.caller_id);
    routes.push({ did: r.caller_id, targetDid: r.campaign_cid, campaignId: r.campaign_id });
  }
  return routes;
}

module.exports = {
  QUESTBLUE_TRUNK,
  MAX_CALLER_IDS,
  normalizeCallerId,
  getOutboundCallerId,
  savePool,
  getRotationStatus,
  getCallbackRoutes,
};
