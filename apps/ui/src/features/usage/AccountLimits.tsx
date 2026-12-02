import { useTranslation } from "react-i18next";
import { EntityAvatar } from "@/components/agent/EntityAvatar";
import { Tip } from "@/components/ui/tooltip";
import type { AccountLimit, AccountLimitSource, LimitWindow } from "@/gen";
import { useNow } from "@/hooks/use-now";
import { harnessLabel, harnessSeed } from "@/lib/entities";
import { absoluteDateTime, absoluteTime } from "@/lib/format";
import { formatList, formatRelativeTime } from "@/lib/i18n";
import { navigate, useApp } from "@/lib/store/appStore";
import { cn } from "@/lib/utils";

import {
  formatPercent,
  limitTone,
  resetCountdown,
  windowAmountLeft,
  windowName,
  windowRemainingPercent,
} from "./presentation";
import { loadAccountLimits, useUsage } from "./usageStore";

/** Providers named the way their makers write them; anything else keeps its id, capitalised. */
const PROVIDER_NAMES: Record<string, string> = {
  claude: "Claude",
  anthropic: "Anthropic",
  codex: "Codex",
  openai: "OpenAI",
  antigravity: "Antigravity",
  gemini: "Gemini",
  synthetic: "Synthetic",
};

function providerName(provider: string): string {
  const known = PROVIDER_NAMES[provider.toLowerCase()];
  if (known) return known;
  return provider ? provider.charAt(0).toUpperCase() + provider.slice(1) : provider;
}

/** A local account is its harness; a proxy credential is its provider. */
function accountName(source: AccountLimitSource, account: AccountLimit): string {
  if (source.kind === "local" && account.harness) return harnessLabel(account.harness);
  return providerName(account.provider);
}

function openProxySettings(): void {
  navigate({ kind: "placeholder", surface: "settings", path: "/settings/providers" });
}

/** "Checked 2 minutes ago" for the page's context line, ticking with the page. */
export function AccountLimitsChecked() {
  const { t } = useTranslation("usage");
  const checkedAt = useUsage((state) => state.accountLimits?.checked_at ?? null);
  const now = useNow(30_000);
  if (!checkedAt) return null;
  return (
    <Tip label={absoluteDateTime(checkedAt)} type="description">
      <span>{t("accountLimits.checked", { when: formatRelativeTime(checkedAt, now) })}</span>
    </Tip>
  );
}

/** How much is left on every account a harness here uses, one section per source. */
export function AccountLimits({ phone = false }: { phone?: boolean }) {
  const { t } = useTranslation(["usage", "common"]);
  const report = useUsage((state) => state.accountLimits);
  const loading = useUsage((state) => state.accountLimitsLoading);
  const error = useUsage((state) => state.accountLimitsError);
  const now = useNow(30_000);

  if (!report) {
    if (error && !loading) {
      const body = (
        <div className="q-empty" style={{ padding: phone ? "20px 16px" : "28px 0" }}>
          <p className="m-0">{error.message}</p>
          <p className="q-faint m-0">{error.hint ?? t("accountLimits.errorHint")}</p>
          <button
            type="button"
            className="q-btn secondary"
            onClick={() => void loadAccountLimits(true)}
          >
            {t("common:tryAgain")}
          </button>
        </div>
      );
      return phone ? <div className="q-ph-group">{body}</div> : <div className="q-sec">{body}</div>;
    }
    return <AccountLimitsSkeleton phone={phone} />;
  }

  if (report.sources.length === 0) {
    const body = (
      <div className="q-empty" style={{ padding: phone ? "20px 16px" : "28px 0" }}>
        <h3>{t("accountLimits.empty.title")}</h3>
        <p>{t("accountLimits.empty.body")}</p>
      </div>
    );
    return phone ? <div className="q-ph-group">{body}</div> : <div className="q-sec">{body}</div>;
  }

  return (
    <>
      {report.sources.map((source) => (
        <Source key={`${source.kind}:${source.id}`} source={source} now={now} phone={phone} />
      ))}
    </>
  );
}

function SourceAside({ source }: { source: AccountLimitSource }) {
  const { t } = useTranslation("usage");
  const harnesses =
    source.harnesses.length > 0
      ? formatList(source.harnesses.map(harnessLabel), "conjunction", "narrow")
      : t("accountLimits.noHarness");
  if (source.kind === "local") return <>{harnesses}</>;
  return (
    <>
      CLIProxyAPI
      <span className="q-sep">·</span>
      {harnesses}
    </>
  );
}

function Source({
  source,
  now,
  phone,
}: {
  source: AccountLimitSource;
  now: number;
  phone: boolean;
}) {
  const { t } = useTranslation("usage");
  const heading =
    source.kind === "local" ? t("accountLimits.thisMachine") : source.label || source.id;
  const headingId = `q-acct-src-${source.kind}-${source.id}`;

  const body =
    source.state !== "ok" ? (
      <SourceUnavailable source={source} phone={phone} />
    ) : source.accounts.length === 0 ? (
      <p className={cn("q-faint q-acct-src-note", phone && "phone")}>
        {t("accountLimits.noAccounts")}
      </p>
    ) : (
      <div className={cn("q-acct-list", !phone && "q-list")}>
        {source.accounts.map((account) => (
          <Account key={account.id} source={source} account={account} now={now} />
        ))}
      </div>
    );

  if (phone) {
    return (
      <section aria-labelledby={headingId}>
        <div className="q-ph-gh q-acct-gh">
          <h2 id={headingId}>{heading}</h2>
          <span className="aside">
            <SourceAside source={source} />
          </span>
        </div>
        <div className="q-ph-group">{body}</div>
      </section>
    );
  }

  return (
    <section className="q-sec" aria-labelledby={headingId}>
      <div className="q-sec-h">
        <h2 id={headingId}>{heading}</h2>
        <span className="aside">
          <SourceAside source={source} />
        </span>
      </div>
      {body}
    </section>
  );
}

function SourceUnavailable({ source, phone }: { source: AccountLimitSource; phone: boolean }) {
  const { t } = useTranslation("usage");
  const keyProblem =
    source.state === "management_key_missing" || source.state === "management_key_rejected";
  const reason = t(
    `accountLimits.sourceState.${source.state as Exclude<typeof source.state, "ok">}`,
  );
  return (
    <p className={cn("q-faint q-acct-src-note", phone && "phone")}>
      {source.detail ? (
        <Tip label={source.detail} type="description">
          <span>{reason}</span>
        </Tip>
      ) : (
        reason
      )}
      {keyProblem ? (
        <>
          {" "}
          <button type="button" className="q-link" onClick={openProxySettings}>
            {t("accountLimits.openProxySettings")}
          </button>
        </>
      ) : null}
    </p>
  );
}

function AccountMark({ account, name }: { account: AccountLimit; name: string }) {
  const host = useApp((state) => state.localHostId) ?? "h4rn";
  if (account.harness) {
    return (
      <EntityAvatar
        seed={harnessSeed(host, account.harness)}
        kind="harness"
        label={name}
        size={16}
      />
    );
  }
  return (
    <span className="q-acct-mono" aria-hidden>
      {name.charAt(0)}
    </span>
  );
}

function Account({
  source,
  account,
  now,
}: {
  source: AccountLimitSource;
  account: AccountLimit;
  now: number;
}) {
  const name = accountName(source, account);
  const label = account.label ?? (source.kind === "proxy" ? account.id : null);
  const disabled = account.state === "disabled";

  return (
    <div className={cn("q-acct", disabled && "off")}>
      <div className="q-acct-h">
        <AccountMark account={account} name={name} />
        <span className="who">
          <span className="name">{name}</span>
          {label ? (
            <span className="label" title={label}>
              {label}
            </span>
          ) : null}
          {account.plan ? <span className="plan">{account.plan}</span> : null}
        </span>
        <AccountMeta account={account} now={now} />
      </div>
      {account.windows.length > 0 && !disabled ? (
        <div className="q-lw-list">
          {account.windows.map((window) => (
            <WindowRow key={window.id} window={window} now={now} />
          ))}
        </div>
      ) : (
        <AccountNote account={account} />
      )}
    </div>
  );
}

/** The few facts that change what the account can do now: cooling, disabled, observed, credits. */
function AccountMeta({ account, now }: { account: AccountLimit; now: number }) {
  const { t } = useTranslation("usage");
  const cooling =
    account.cooling_until && Date.parse(account.cooling_until) > now ? account.cooling_until : null;
  const observedAt = account.windows
    .filter((window) => window.observed && window.observed_at)
    .map((window) => window.observed_at as string)
    .sort()[0];
  const items: React.ReactNode[] = [];
  if (cooling) {
    items.push(
      <Tip
        key="cooling"
        type="description"
        label={t("accountLimits.resetsIn", { countdown: resetCountdown(cooling, now) ?? "" })}
      >
        <span className="q-warn">
          {t("accountLimits.coolingUntil", { time: absoluteTime(cooling) })}
        </span>
      </Tip>,
    );
  }
  if (account.state === "disabled") {
    items.push(<span key="disabled">{t("accountLimits.disabled")}</span>);
  }
  if (observedAt && account.state !== "disabled") {
    items.push(
      <Tip key="observed" type="description" label={t("accountLimits.observedHint")}>
        <span>{t("accountLimits.observed", { when: formatRelativeTime(observedAt, now) })}</span>
      </Tip>,
    );
  }
  if (account.reset_credits && account.state !== "disabled") {
    items.push(
      <span key="credits">
        {t("accountLimits.resetCredits", { count: account.reset_credits })}
      </span>,
    );
  }
  if (items.length === 0) return null;
  return <span className="meta">{items}</span>;
}

/** One faint line for an account with nothing to measure. */
function AccountNote({ account }: { account: AccountLimit }) {
  const { t } = useTranslation("usage");
  if (account.state === "disabled") return null;
  const text =
    account.state === "ok"
      ? t("accountLimits.noWindows")
      : t(`accountLimits.accountState.${account.state}`);
  return (
    <p className="q-acct-note">
      {account.state === "error" && account.detail ? (
        <Tip label={account.detail} type="description">
          <span>{text}</span>
        </Tip>
      ) : (
        text
      )}
    </p>
  );
}

function WindowRow({ window, now }: { window: LimitWindow; now: number }) {
  const { t } = useTranslation("usage");
  const name = windowName(window);
  const remaining = windowRemainingPercent(window);
  const tone = limitTone(remaining);
  const amount = windowAmountLeft(window);
  const left =
    amount ??
    (remaining === null
      ? "—"
      : t("accountLimits.percentLeft", { percent: formatPercent(remaining) }));
  const countdown = resetCountdown(window.resets_at, now);
  const reset = window.resets_at
    ? countdown
      ? t("accountLimits.resetsIn", { countdown })
      : t("accountLimits.resetsNow")
    : null;
  const summary = countdown
    ? t("accountLimits.meterResets", { window: name, left, countdown })
    : t("accountLimits.meter", { window: name, left });

  return (
    <div className="q-lw">
      <span className="q-lw-n" title={name}>
        {name}
      </span>
      {remaining === null ? (
        <span className="q-lw-none" aria-hidden />
      ) : (
        <div className={cn("q-meter", tone)} role="img" aria-label={summary}>
          <i style={{ width: `${remaining}%` }} />
        </div>
      )}
      <span className={cn("q-lw-v", tone && `q-${tone}`)}>{left}</span>
      {reset && window.resets_at ? (
        <Tip label={absoluteDateTime(window.resets_at)} type="description">
          <span className="q-lw-r">{reset}</span>
        </Tip>
      ) : (
        <span className="q-lw-r" />
      )}
    </div>
  );
}

function AccountLimitsSkeleton({ phone }: { phone: boolean }) {
  const accounts = ["a", "b"].map((key) => (
    <div className="q-acct" key={key}>
      <div className="q-acct-h">
        <div className="q-skel rounded-full" style={{ width: 16, height: 16 }} />
        <div className="q-skel" style={{ width: 180, height: 10 }} />
      </div>
      <div className="q-lw-list">
        {["1", "2"].map((row) => (
          <div className="q-lw" key={row}>
            <div className="q-skel q-lw-n" style={{ width: 64, height: 8 }} />
            <div className="q-skel" style={{ height: 6 }} />
          </div>
        ))}
      </div>
    </div>
  ));
  return phone ? (
    <div className="q-ph-group q-acct-list" aria-hidden>
      {accounts}
    </div>
  ) : (
    <div className="q-sec" aria-hidden>
      <div className="q-skel mb-3" style={{ width: 120, height: 12 }} />
      <div className="q-list q-acct-list">{accounts}</div>
    </div>
  );
}
