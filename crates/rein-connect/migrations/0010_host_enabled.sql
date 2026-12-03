-- Each host has an account-wide on/off switch (ADR-057).
--
-- A daemon reports its full host list every few seconds, so the switch cannot
-- live on a `machine_hosts` row. It is keyed by machine and host name, the
-- pair `machine_hosts` already keeps unique, so a host that disappears from a
-- report and later comes back is still disabled.
CREATE TABLE machine_host_settings (
    machine_id UUID NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    enabled    BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (machine_id, name)
);

-- Host rows are now updated in place on each report rather than deleted and
-- re-inserted, so a host keeps its id while it stays listed and a client's
-- switch names a row that still exists. The report order is kept here: the
-- first host is the daemon's own.
ALTER TABLE machine_hosts ADD COLUMN ordinal INTEGER NOT NULL DEFAULT 0;
