import { useSyncExternalStore } from "react";
import type {
  AccountLimitsInterval,
  AccountLimitsReport,
  AccountLimitsSettings,
  AutoResumePolicy,
  FailoverOptions,
  LimitStatus,
  LimitsReport,
  ProtoError,
  Resets,
  ThreadId,
  Usage,
  UsageBucket,
  UsageRange,
  UsageReport,
  UsageScope,
} from "@/gen";
import { clientSource, toProtoError } from "@/lib/client/errors";
import { onAccountLimitsFrame, onProxyFrame, onUsageFrame } from "@/lib/client/frames";
import {
  applyLimitObservation,
  applyResumeSchedule,
  getState as getAppState,
  getClient,
  onClientChange,
} from "@/lib/store/appStore";

export type RangeKey = "today" | "14d" | "30d" | "all";
export type GroupKey = "harness" | "model";
export type ChartMetric = "tokens" | "cost";
/** Activity is what ran; Limits is how much each account has left. */
export type UsageView = "activity" | "limits";

export type LiveUsage = {
  thread_id: ThreadId;
  run_id: string | null;
  usage: Usage;
  ttft_ms: number;
  tps: number | null;
  elapsed_ms: number;
  tool_ms: number;
  at: string;
};

export type UsageQuery = {
  view: UsageView;
  scope: UsageScope;
  scopeId: string | null;
  range: RangeKey;
  groupBy: GroupKey;
  tableView: boolean;
  metric: ChartMetric;
};

export type UsageState = {
  query: UsageQuery;
  report: UsageReport | null;
  reportLoading: boolean;
  reportError: ProtoError | null;
  limits: LimitsReport | null;
  limitsLoading: boolean;
  limitsError: ProtoError | null;
  resets: Resets | null;
  resetsLoading: boolean;
  resetsError: ProtoError | null;
  /** How much is left on each account, as the daemon last read it. */
  accountLimits: AccountLimitsReport | null;
  accountLimitsLoading: boolean;
  accountLimitsError: ProtoError | null;
  /** When `accountLimits` arrived, by this client's clock. */
  accountLimitsLoadedAt: number | null;
  /** How often the daemon reads every account in the background; `null` until loaded. */
  accountLimitsSettings: AccountLimitsSettings | null;
  accountLimitsSettingsSaving: boolean;
  accountLimitsSettingsError: ProtoError | null;
  /**
   * Whether this connection may change the settings (it holds admin scope).
   * An older daemon does not say: the picker is offered and goes back if the
   * daemon refuses.
   */
  accountLimitsSettingsEditable: boolean;
  /** The daemon predates account limits (`hello.account_limits`); nothing is asked. */
  accountLimitsUnsupported: boolean;
  live: Record<ThreadId, LiveUsage>;
  pending: Record<ThreadId, "cancel" | "resume" | "failover" | undefined>;
  /** What each limit-hit thread could fail over to, as the daemon last said. */
  failover: Record<ThreadId, FailoverOptions | undefined>;
  actionError: ProtoError | null;
  policySaving: boolean;
  policyError: ProtoError | null;
  lastLoadedAt: number | null;
};

const DAY = 24 * 60 * 60 * 1000;

/** The presentation filter is only a `since`; all accounting stays in Rust. */
export function rangeFor(key: RangeKey, now = Date.now()): UsageRange {
  if (key === "all") return { since: null, until: null };
  if (key === "today") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return { since: start.toISOString(), until: null };
  }
  const days = key === "14d" ? 14 : 30;
  return { since: new Date(now - days * DAY).toISOString(), until: null };
}

export function bucketFor(key: RangeKey): UsageBucket {
  return key === "today" ? "hour" : "day";
}

function initialState(): UsageState {
  return {
    query: {
      view: "activity",
      scope: "global",
      scopeId: null,
      range: "14d",
      groupBy: "harness",
      tableView: false,
      metric: "tokens",
    },
    report: null,
    reportLoading: false,
    reportError: null,
    limits: null,
    limitsLoading: false,
    limitsError: null,
    resets: null,
    resetsLoading: false,
    resetsError: null,
    accountLimits: null,
    accountLimitsLoading: false,
    accountLimitsError: null,
    accountLimitsLoadedAt: null,
    accountLimitsSettings: null,
    accountLimitsSettingsSaving: false,
    accountLimitsSettingsError: null,
    accountLimitsSettingsEditable: true,
    accountLimitsUnsupported: false,
    live: {},
    pending: {},
    failover: {},
    actionError: null,
    policySaving: false,
    policyError: null,
    lastLoadedAt: null,
  };
}

type Listener = () => void;

let state = initialState();
const listeners = new Set<Listener>();
let reportRequest = 0;
let accountLimitsRequest = 0;
/**
 * Moves on whenever the transport client is replaced (a machine switch,
 * sign-in or pairing): an answer to a request made through an older client
 * describes another machine and is dropped.
 */
let clientGeneration = 0;
/**
 * The latest proxy configuration revision a `profiles_changed` frame
 * announced through this client. A Limits report checked against an older
 * one (a frame queued before the edit and delivered after it) is dropped.
 */
let configRevision = 0;
/**
 * Set by a reconnect: the daemon may have restarted, so its configuration
 * revision (seeded from its clock) and its report times may both be behind
 * the ones seen before. The next report is taken whatever its time, and the
 * revision starts over.
 */
let reconnectedSinceReport = false;

/**
 * Forgets everything the Limits view learned from the previous client: its
 * report (whose "This machine" is another machine now), its freshness, its
 * capability and its settings. Requests in flight through the old client
 * are dropped when they answer.
 */
function forgetAccountLimits(): void {
  clientGeneration += 1;
  accountLimitsRequest += 1;
  configRevision = 0;
  reconnectedSinceReport = false;
  patch({
    accountLimits: null,
    accountLimitsLoading: false,
    accountLimitsError: null,
    accountLimitsLoadedAt: null,
    accountLimitsSettings: null,
    accountLimitsSettingsSaving: false,
    accountLimitsSettingsError: null,
    accountLimitsSettingsEditable: true,
    accountLimitsUnsupported: false,
  });
}

/** How many Usage pages are on screen; a proxy edit re-reads the Limits view only while one is. */
let usagePagesOpen = 0;

/** Marks the Usage page as on screen; call the returned function when it leaves. */
export function usagePageOpened(): () => void {
  usagePagesOpen += 1;
  return () => {
    usagePagesOpen -= 1;
  };
}

/** The daemon caches a read for about a minute; asking sooner returns the same report. */
const ACCOUNT_LIMITS_FRESH_MS = 60_000;

/**
 * How long a Limits read may take. A cold read legitimately waits up to the
 * daemon's 30 s per-source backstop, then up to 5 s each to share it with and
 * read other machines from Connect, so the default 10 s would give up on an
 * answer that is on its way.
 */
export const ACCOUNT_LIMITS_TIMEOUT_MS = 50_000;

/** Whether `error` is the client refusing a request an older daemon cannot parse. */
function isUnsupported(error: unknown): boolean {
  const proto = toProtoError(error);
  return clientSource(proto)?.kind === "accountLimitsUnsupported";
}

function setState(next: UsageState): void {
  state = next;
  for (const listener of listeners) listener();
}

function patch(next: Partial<UsageState>): void {
  setState({ ...state, ...next });
}

export function getUsageState(): UsageState {
  return state;
}

export function useUsage<T>(selector: (value: UsageState) => T): T {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => selector(state),
    () => selector(state),
  );
}

/** Token totals plotted by the chart; cached input is already inside input. */
export function seriesTotals(report: UsageReport | null): Array<{ key: string; total: number }> {
  if (!report) return [];
  return report.series.map((series) => ({
    key: series.key,
    total: series.points.reduce(
      (sum, point) => sum + point.totals.input_tokens + point.totals.output_tokens,
      0,
    ),
  }));
}

export function totalsValue(
  totals: { input_tokens: number; output_tokens: number; cost_micros: number },
  metric: ChartMetric,
): number {
  if (metric === "cost") return totals.cost_micros / 1_000_000;
  return totals.input_tokens + totals.output_tokens;
}

export async function loadUsage(): Promise<void> {
  const request = ++reportRequest;
  patch({ reportLoading: true, reportError: null });
  const query = state.query;
  try {
    const response = await getClient().request({
      type: "get_usage",
      scope: query.scope,
      scope_id: query.scope === "global" ? null : query.scopeId,
      range: rangeFor(query.range),
      group_by: query.groupBy,
      bucket: bucketFor(query.range),
      series_group_by: query.groupBy,
      include_children: query.scope === "thread",
    });
    if (response.type !== "usage_report" || request !== reportRequest) return;
    patch({
      report: response.report,
      reportLoading: false,
      reportError: null,
      lastLoadedAt: Date.now(),
    });
  } catch (error) {
    if (request !== reportRequest) return;
    patch({ reportLoading: false, reportError: toProtoError(error) });
  }
}

export async function loadLimits(): Promise<void> {
  patch({ limitsLoading: true, limitsError: null });
  try {
    const response = await getClient().request({ type: "get_limits" });
    if (response.type !== "limits") return;
    patch({ limits: response.report, limitsLoading: false, limitsError: null });
  } catch (error) {
    patch({ limitsLoading: false, limitsError: toProtoError(error) });
  }
}

export async function loadResets(): Promise<void> {
  patch({ resetsLoading: true, resetsError: null });
  try {
    const response = await getClient().request({ type: "list_resets" });
    if (response.type !== "resets") return;
    patch({ resets: response.resets, resetsLoading: false, resetsError: null });
  } catch (error) {
    patch({ resetsLoading: false, resetsError: toProtoError(error) });
  }
}

/**
 * Whether `next` may replace `current`: a report the daemon assembled
 * earlier than the one on screen never does, so a slow answer cannot undo a
 * pushed frame and a late frame cannot undo a refresh.
 */
export function isNewerAccountLimits(
  next: AccountLimitsReport,
  current: AccountLimitsReport | null,
): boolean {
  if (!current) return true;
  const nextAt = Date.parse(next.checked_at);
  const currentAt = Date.parse(current.checked_at);
  if (!Number.isFinite(nextAt) || !Number.isFinite(currentAt)) return true;
  return nextAt >= currentAt;
}

/**
 * Whether a report was checked against the latest proxy configuration this
 * client has heard of. An older daemon does not say: its reports are taken.
 */
function coversLatestEdit(report: AccountLimitsReport): boolean {
  return report.config_revision === undefined || report.config_revision >= configRevision;
}

/**
 * Puts a report on screen unless it is older than the one shown or predates
 * the latest proxy edit; `true` when it was taken.
 */
function takeAccountLimits(report: AccountLimitsReport, extra: Partial<UsageState> = {}): boolean {
  if (
    !coversLatestEdit(report) ||
    (!reconnectedSinceReport && !isNewerAccountLimits(report, state.accountLimits))
  ) {
    if (Object.keys(extra).length > 0) patch(extra);
    return false;
  }
  reconnectedSinceReport = false;
  patch({
    ...extra,
    accountLimits: report,
    accountLimitsError: null,
    accountLimitsLoadedAt: Date.now(),
  });
  return true;
}

/**
 * Reads how much is left on each account. `refresh` asks the daemon to read
 * the sources again instead of answering from its cache. The report on
 * screen stays while a new one loads, and an answer to an older request
 * never replaces a newer one.
 */
export async function loadAccountLimits(refresh = false): Promise<void> {
  const request = ++accountLimitsRequest;
  patch({ accountLimitsLoading: true, accountLimitsError: null });
  try {
    const response = await getClient().request(
      { type: "get_account_limits", refresh },
      { timeoutMs: ACCOUNT_LIMITS_TIMEOUT_MS },
    );
    if (request !== accountLimitsRequest) return;
    if (response.type !== "account_limits") {
      patch({ accountLimitsLoading: false });
      return;
    }
    takeAccountLimits(response.report, {
      accountLimitsLoading: false,
      accountLimitsUnsupported: false,
    });
  } catch (error) {
    if (request !== accountLimitsRequest) return;
    if (isUnsupported(error)) {
      patch({
        accountLimitsLoading: false,
        accountLimitsError: null,
        accountLimitsUnsupported: true,
      });
      return;
    }
    patch({ accountLimitsLoading: false, accountLimitsError: toProtoError(error) });
  }
}

/** Reads how often the daemon checks every account. */
export async function loadAccountLimitsSettings(): Promise<void> {
  const generation = clientGeneration;
  try {
    const response = await getClient().request({ type: "get_account_limits_settings" });
    if (generation !== clientGeneration) return;
    if (response.type !== "account_limits_settings") return;
    patch({
      accountLimitsSettings: response.settings,
      accountLimitsSettingsError: null,
      accountLimitsSettingsEditable: response.editable ?? true,
      accountLimitsUnsupported: false,
    });
  } catch (error) {
    if (generation !== clientGeneration) return;
    if (isUnsupported(error)) {
      patch({ accountLimitsSettingsError: null, accountLimitsUnsupported: true });
      return;
    }
    patch({ accountLimitsSettingsError: toProtoError(error) });
  }
}

/**
 * Changes how often the daemon checks every account. The choice shows at
 * once and goes back to the daemon's value if it refuses (a device without
 * admin scope, for one).
 */
export async function setAccountLimitsInterval(interval: AccountLimitsInterval): Promise<boolean> {
  const previous = state.accountLimitsSettings;
  const generation = clientGeneration;
  patch({
    accountLimitsSettings: { ...(previous ?? {}), refresh_interval: interval },
    accountLimitsSettingsSaving: true,
    accountLimitsSettingsError: null,
  });
  try {
    const response = await getClient().request({
      type: "set_account_limits_settings",
      settings: { ...(previous ?? {}), refresh_interval: interval },
    });
    if (generation !== clientGeneration) return false;
    if (response.type === "account_limits_settings") {
      patch({ accountLimitsSettings: response.settings, accountLimitsSettingsSaving: false });
      return response.settings.refresh_interval === interval;
    }
    patch({ accountLimitsSettingsSaving: false });
    return false;
  } catch (error) {
    if (generation !== clientGeneration) return false;
    patch({
      accountLimitsSettings: previous,
      accountLimitsSettingsSaving: false,
      accountLimitsSettingsError: toProtoError(error),
    });
    return false;
  }
}

/** The Limits view's refresh: a fresh read of every account, plus the limit hits below it. */
export function refreshAccountLimits(): void {
  void loadAccountLimits(true);
  void loadLimits();
  void loadResets();
}

export function setView(view: UsageView): void {
  if (view === state.query.view) return;
  patch({ query: { ...state.query, view } });
  if (view === "limits") loadAccountLimitsIfStale();
}

/** Opens the Limits view on a report no older than the daemon's own cache. */
export function loadAccountLimitsIfStale(now = Date.now()): void {
  const loadedAt = state.accountLimitsLoadedAt;
  if (state.accountLimitsLoading) return;
  if (loadedAt !== null && now - loadedAt < ACCOUNT_LIMITS_FRESH_MS) return;
  void loadAccountLimits(false);
}

export function refreshUsage(): void {
  void loadUsage();
  void loadLimits();
  void loadResets();
}

export function setScope(scope: UsageScope): void {
  const thread = selectedThread();
  const query: UsageQuery = {
    ...state.query,
    scope,
    scopeId: scope === "global" ? null : scopeIdFor(scope, thread),
  };
  patch({ query });
  void loadUsage();
}

export function setRange(range: RangeKey): void {
  patch({ query: { ...state.query, range } });
  void loadUsage();
}

export function setGroupBy(groupBy: GroupKey): void {
  patch({ query: { ...state.query, groupBy } });
  void loadUsage();
}

export function setTableView(tableView: boolean): void {
  patch({ query: { ...state.query, tableView } });
}

export function setMetric(metric: ChartMetric): void {
  patch({ query: { ...state.query, metric } });
}

export function selectedThread() {
  const app = getAppState();
  const threadId =
    app.ui.selectedThreadId ?? (app.ui.route.kind === "thread" ? app.ui.route.threadId : null);
  return threadId ? (app.threads[threadId] ?? null) : null;
}

function scopeIdFor(scope: UsageScope, thread: ReturnType<typeof selectedThread>): string | null {
  if (!thread) return null;
  if (scope === "thread") return thread.thread_id;
  if (scope === "workspace") return thread.workspace_path;
  if (scope === "machine") return thread.host;
  return null;
}

export async function cancelResume(threadId: ThreadId): Promise<void> {
  patch({ pending: { ...state.pending, [threadId]: "cancel" }, actionError: null });
  try {
    const response = await getClient().request({ type: "cancel_resume", thread_id: threadId });
    if (response.type === "resume_changed") applyResumeSchedule(response.schedule);
    await Promise.all([loadResets(), loadLimits()]);
  } catch (error) {
    patch({ actionError: toProtoError(error) });
  } finally {
    patch({ pending: { ...state.pending, [threadId]: undefined } });
  }
}

export async function resumeNow(threadId: ThreadId): Promise<void> {
  patch({ pending: { ...state.pending, [threadId]: "resume" }, actionError: null });
  try {
    const response = await getClient().request({ type: "resume_now", thread_id: threadId });
    if (response.type === "resume_changed") applyResumeSchedule(response.schedule);
    await Promise.all([loadResets(), loadLimits()]);
  } catch (error) {
    patch({ actionError: toProtoError(error) });
  } finally {
    patch({ pending: { ...state.pending, [threadId]: undefined } });
  }
}

/** Asks the daemon where a limit-hit thread could go, and keeps the answer. */
export async function loadFailoverOptions(threadId: ThreadId): Promise<void> {
  try {
    const response = await getClient().request({
      type: "list_failover_options",
      thread_id: threadId,
    });
    if (response.type === "failover_options") {
      patch({ failover: { ...state.failover, [threadId]: response.options } });
    }
  } catch (error) {
    patch({ actionError: toProtoError(error) });
  }
}

/**
 * Resumes a limit-hit thread now on another model or account. `choice` is one
 * of the daemon's options; `null` takes the daemon's default.
 */
export async function failOver(
  threadId: ThreadId,
  choice: { model: string; account: string | null } | null,
): Promise<void> {
  patch({ pending: { ...state.pending, [threadId]: "failover" }, actionError: null });
  try {
    const response = await getClient().request({
      type: "fail_over",
      thread_id: threadId,
      model: choice?.model ?? null,
      account: choice?.account ?? null,
    });
    if (response.type === "resume_changed") applyResumeSchedule(response.schedule);
    patch({ failover: { ...state.failover, [threadId]: undefined } });
    await Promise.all([loadResets(), loadLimits()]);
  } catch (error) {
    patch({ actionError: toProtoError(error) });
  } finally {
    patch({ pending: { ...state.pending, [threadId]: undefined } });
  }
}

export async function setAutoResumePolicy(policy: AutoResumePolicy): Promise<boolean> {
  patch({ policySaving: true, policyError: null });
  try {
    await getClient().request({ type: "set_auto_resume_policy", policy });
    await loadLimits();
    return true;
  } catch (error) {
    patch({ policyError: toProtoError(error) });
    return false;
  } finally {
    patch({ policySaving: false });
  }
}

let watching = false;
let unbindReady: (() => void) | null = null;

/**
 * Follows `client`'s reconnects. A reconnect may reach a restarted daemon,
 * whose revision and clock can be behind the old one's (a clock corrected
 * backwards): the revision starts over, the next report is taken whatever
 * its time, and the report shown is no longer fresh.
 */
function followReconnects(client: ReturnType<typeof getClient>): void {
  unbindReady?.();
  unbindReady = client.onReady((info) => {
    if (!info.reconnected || client !== getClient()) return;
    configRevision = 0;
    reconnectedSinceReport = true;
    patch({ accountLimitsLoadedAt: null });
    // The page's own online handler may have run first and skipped the read
    // while the old report still counted as fresh; read again here.
    rereadOpenLimits();
  });
}

/** Reads account limits again when the Limits view is on screen. */
function rereadOpenLimits(): void {
  if (usagePagesOpen > 0 && state.query.view === "limits" && !state.accountLimitsUnsupported) {
    void loadAccountLimits(false);
  }
}

/** Subscribes once for the life of the app; ticks arrive outside the journal. */
export function startUsageWatch(): void {
  if (watching) return;
  watching = true;
  // A new client talks to another machine (or the same one afresh): what
  // the Limits view showed is forgotten and read again from it.
  onClientChange((client) => {
    forgetAccountLimits();
    followReconnects(client);
  });
  followReconnects(getClient());
  // Each background read and each refresh arrives whole; an older one is
  // dropped, and so is one a replaced client received.
  onAccountLimitsFrame((report, source) => {
    if (source !== undefined && source !== getClient()) return;
    takeAccountLimits(report);
  });
  // A proxy profile edit (or routing toggle) clears the daemon's cache, so
  // the report on screen may list a profile that changed: it is no longer
  // fresh, and the Limits view, when open, reads again.
  onProxyFrame((event) => {
    if (event.type !== "profiles_changed") return;
    configRevision = Math.max(configRevision, event.config_revision ?? 0);
    patch({ accountLimitsLoadedAt: null });
    rereadOpenLimits();
  });
  onUsageFrame((event) => {
    if (event.type === "usage_tick") {
      setState({
        ...state,
        live: {
          ...state.live,
          [event.thread_id]: {
            thread_id: event.thread_id,
            run_id: event.run_id,
            usage: event.usage,
            ttft_ms: event.ttft_ms,
            tps: event.tps,
            elapsed_ms: event.elapsed_ms,
            tool_ms: event.tool_ms,
            at: event.at,
          },
        },
      });
      return;
    }
    if (event.type === "limit_status") {
      applyLimitObservation(event.status);
      const report = state.limits;
      if (report) {
        const limits: LimitStatus[] = [
          event.status,
          ...report.limits.filter(
            (limit) =>
              limit.observed_at !== event.status.observed_at ||
              limit.thread_id !== event.status.thread_id,
          ),
        ].slice(0, 40);
        setState({ ...state, limits: { ...report, limits } });
      }
      void loadResets();
      return;
    }
    applyResumeSchedule(event.schedule);
    void loadResets();
  });
}

export function resetUsageStoreForTests(): void {
  state = initialState();
  reportRequest += 1;
  accountLimitsRequest += 1;
  configRevision = 0;
  reconnectedSinceReport = false;
  for (const listener of listeners) listener();
}
