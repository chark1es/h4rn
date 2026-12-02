-- Each machine's latest account-limits snapshot (ADR-064).
--
-- A signed-in daemon replaces its own row after every background read, so
-- every other machine of the user can list the same accounts without
-- reaching this one. The report is the daemon's own sources as JSON (account
-- labels, hashed identities and allowance windows; never a key, token or
-- provider body), re-encoded by connect after validation. Reads ignore rows
-- older than a day; a write sweeps them for that user.
CREATE TABLE account_limit_snapshots (
    user_id     UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    machine_id  UUID NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
    report      TEXT NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, machine_id)
);
