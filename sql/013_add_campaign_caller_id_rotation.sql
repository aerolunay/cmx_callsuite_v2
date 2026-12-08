-- ==================================================
-- Migration: daily Caller ID rotation for QuestBlue campaigns
-- ==================================================
-- Per explicit request — a campaign on the QuestBlue trunk (CMXCallSuite)
-- can register up to 10 Caller IDs. Each Eastern calendar day the
-- campaign dials out as ONE of them, picked at random from the ones not
-- used yet in the current cycle; once every one has been used, a new
-- cycle starts. See backend/services/callerIdRotationService.js.
--
-- campaign_caller_ids     — the pool. used_in_cycle marks the ones
--                           already picked in the current cycle.
-- campaign_caller_id_days — the pick for each campaign and day (one row
--                           per day, so the number stays the same all day
--                           and across restarts). Also the history of
--                           which number was used when.
--
-- A campaign with an empty pool keeps using vicidial_campaigns.campaign_cid
-- exactly as before. Run manually when deploying; it takes seconds.
-- ==================================================

CREATE TABLE IF NOT EXISTS cmx_dialer.campaign_caller_ids (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  campaign_id VARCHAR(8) NOT NULL,
  caller_id VARCHAR(10) NOT NULL,
  used_in_cycle TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_campaign_caller_id (campaign_id, caller_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS cmx_dialer.campaign_caller_id_days (
  campaign_id VARCHAR(8) NOT NULL,
  day DATE NOT NULL,
  caller_id VARCHAR(10) NOT NULL,
  picked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (campaign_id, day)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
