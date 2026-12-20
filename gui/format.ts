/**
 * Number and date formatting through the host's I18n service, so values follow the
 * interface language exactly as the app writes them. Model references and token totals
 * are plain string/number work, carried over from the old Solid GUI unchanged.
 */

type I18nLike = {
  Number(value: number, format?: NumberFormat): string;
  Date(ms: number, style: DateStyle): string;
  RelativeTime(value: number, unit: TimeUnit): string;
};

function trimmed(value: number, digits: number): string {
  return value.toFixed(digits).replace(/\.?0+$/, "");
}

/**
 * Compact token counts: 1.03B, 158.8M, 4.5K, 812. Manual, not `I18n.Number` compact:
 * the host renders lowercase suffixes ("3b") where uppercase ("3B") is expected.
 */
export function formatTokens(I18n: I18nLike, value: number): string {
  void I18n;
  if (!Number.isFinite(value) || value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${trimmed(value / 1e9, 2)}B`;
  if (abs >= 1e6) return `${trimmed(value / 1e6, 1)}M`;
  if (abs >= 1e3) return `${trimmed(value / 1e3, 1)}K`;
  return String(Math.round(value));
}

/** A USD amount (the session cost already is dollars); tiny values stay readable. */
export function formatCost(I18n: I18nLike, value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0";
  if (value < 0.0001) return "<$0.0001";
  const digits = value < 1 ? 4 : 2;
  return I18n.Number(value, { style: "currency", currency: "USD", maxFraction: digits });
}

/** A span as "45s", "3m 05s" or "2h 14m". */
export function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return `${minutes}m ${String(rest).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** "3 minutes ago" / "2 hours ago" in the interface language, or a short day beyond that. */
export function formatAgo(I18n: I18nLike, timestamp: number, now: number): string {
  if (!timestamp) return "—";
  const diff = Math.max(0, now - timestamp);
  if (diff < 60_000) return I18n.RelativeTime(-Math.max(1, Math.round(diff / 1_000)), "second");
  if (diff < 3_600_000) return I18n.RelativeTime(-Math.floor(diff / 60_000), "minute");
  if (diff < 86_400_000) return I18n.RelativeTime(-Math.floor(diff / 3_600_000), "hour");
  return I18n.Date(timestamp, "monthDay");
}

/** A context/output limit as "128K" or "1M"; "—" when the catalog does not say. */
export function formatContext(I18n: I18nLike, value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "—";
  return formatTokens(I18n, value);
}

export type ParsedModel = {
  providerID: string;
  modelID: string;
  variant: string;
  /** `provider/model`, without a variant. */
  base: string;
};

export function splitModel(reference: string | undefined): ParsedModel {
  const value = (reference ?? "").trim();
  if (!value) return { providerID: "", modelID: "", variant: "", base: "" };
  const hash = value.indexOf("#");
  const withoutVariant = hash === -1 ? value : value.slice(0, hash);
  const variant = hash === -1 ? "" : value.slice(hash + 1);
  const slash = withoutVariant.indexOf("/");
  if (slash === -1) {
    return { providerID: "", modelID: withoutVariant, variant, base: withoutVariant };
  }
  return {
    providerID: withoutVariant.slice(0, slash),
    modelID: withoutVariant.slice(slash + 1),
    variant,
    base: withoutVariant,
  };
}

export function modelReference(providerID: string, modelID: string, variant?: string): string {
  if (!providerID || !modelID) return "";
  return `${providerID}/${modelID}${variant ? `#${variant}` : ""}`;
}

export function shortModel(reference: string | undefined): string {
  const parsed = splitModel(reference);
  if (!parsed.base) return "";
  return parsed.variant ? `${parsed.base}#${parsed.variant}` : parsed.base;
}

/** The token total of a session's last step, cache reads and writes included. */
export function usageTotal(usage: SessionUsage | undefined): number {
  if (!usage) return 0;
  return (
    (usage.input ?? 0) +
    (usage.output ?? 0) +
    (usage.reasoning ?? 0) +
    (usage.cacheRead ?? 0) +
    (usage.cacheWrite ?? 0)
  );
}

export type LiveStatus = "running" | "done" | "failed" | "idle";

/** The locale key for a live row: running beats outcome, outcome beats idle. */
export function statusKey(status: LiveStatus): string {
  switch (status) {
    case "running":
      return "panel.live.running";
    case "done":
      return "panel.live.done";
    case "failed":
      return "panel.live.failed";
    default:
      return "panel.live.idle";
  }
}

/** A session's live status from what the app holds for it (there is no outcome field any more). */
export function liveStatus(session: Session, running: boolean): LiveStatus {
  if (running) return "running";
  if (session.status === "error" || session.lastErrorStatus !== undefined) return "failed";
  const updated = session.updated ?? 0;
  const created = session.created ?? 0;
  if (updated > created || (session.messages ?? 0) > 0) return "done";
  return "idle";
}
