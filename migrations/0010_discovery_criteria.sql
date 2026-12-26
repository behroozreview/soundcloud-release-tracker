ALTER TABLE discovery_candidates ADD COLUMN eligibility_verified_at TEXT;
ALTER TABLE discovery_candidates ADD COLUMN eligibility_attempted_at TEXT;
ALTER TABLE discovery_candidates ADD COLUMN eligible INTEGER NOT NULL DEFAULT 0;
ALTER TABLE discovery_candidates ADD COLUMN public_track_count INTEGER;
ALTER TABLE discovery_candidates ADD COLUMN recent_track_date TEXT;
ALTER TABLE discovery_candidates ADD COLUMN criteria_exempt INTEGER NOT NULL DEFAULT 0;

UPDATE discovery_candidates SET criteria_exempt = 1;

CREATE INDEX discovery_candidates_validation_idx
  ON discovery_candidates(status, eligibility_verified_at, eligibility_attempted_at);
