import { satsToBtc } from "./api";

export interface Hacker {
  address: string;
  label: string | null;
  source: string;
  hackId?: string;
  totalReceivedSats: number;
  lastGraphActivityAt?: string | null;
  recentVictimCount?: number;
  recentDownstreamCount?: number;
  recentMovedCount?: number;
}

export interface RecentHackerEntry {
  address: string;
  at: string;
  victims: number;
  downstream: number;
  moved?: number;
}

export interface HackerGroup {
  source: string;
  label: string;
  totalReceivedSats: number;
  items: Hacker[];
}

export interface HackerDropdownGroup {
  source: string;
  label: string;
  items: Hacker[];
}

export interface HackerDropdownHackSection {
  hackId: string;
  label: string;
  sourceGroups: HackerDropdownGroup[];
}

export interface HackerDropdownSections {
  recent: HackerDropdownGroup | null;
  hackSections: HackerDropdownHackSection[];
  /** Source-X addresses from every hack, one optgroup, no per-hack separator. */
  xGroup: HackerDropdownGroup | null;
}

const HACK_ORDER: Array<{ id: string; label: string }> = [
  { id: "coldcard", label: "Coldcard" },
  { id: "liquid", label: "Liquid" },
  { id: "ledger", label: "Ledger" },
  { id: "binance", label: "Binance" },
];

const X_SOURCE = "x";

const SOURCE_LABELS: Record<string, string> = {
  coldcardwatch: "coldcardwatch.com",
  coldcard_sweep_watch: "Coldcard Sweep Watch",
  coldcard_hack_tracker: "Coldcard Hack Tracker",
  bitquery_coldcard: "Bitquery Coldcard Hack",
  public_seed: "Public seed list",
  local_config: "Local config",
  admin: "Manual",
  ops: "Ops CLI",
  x: "X",
};

const RECENT_GROUP_SOURCE = "__recent__";

export function formatSourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source;
}

export function isHackerRecent(address: string, recentAddresses: ReadonlySet<string>): boolean {
  return recentAddresses.has(address);
}

/** Client-side filter mirroring server filterFlaggedHackersCache q matching. */
export function filterHackers(hackers: Hacker[], q: string): Hacker[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return hackers;
  return hackers.filter((h) => {
    if (h.address.toLowerCase().includes(needle)) return true;
    if (h.label != null && h.label.toLowerCase().includes(needle)) return true;
    return false;
  });
}

function activitySuffix(hacker: Hacker): string {
  const victims = hacker.recentVictimCount ?? 0;
  const downstream = hacker.recentDownstreamCount ?? 0;
  const moved = hacker.recentMovedCount ?? 0;
  if (victims === 0 && downstream === 0 && moved === 0) return "";
  const parts: string[] = [];
  if (victims > 0) parts.push(`${victims} victim${victims === 1 ? "" : "s"}`);
  if (downstream > 0) parts.push(`${downstream} downstream`);
  if (moved > 0) parts.push(`${moved} moved`);
  return ` · ${parts.join(", ")}`;
}

/** YYYY-MM-DD from an ISO timestamp, for the Last activity option label. */
export function formatActivityStamp(at: string): string {
  return at.slice(0, 10);
}

export function formatHackerOptionLabel(hacker: Hacker, recent: boolean): string {
  const name = (hacker.label ?? hacker.address.slice(0, 12)) + "…";
  const btc = `(${satsToBtc(hacker.totalReceivedSats)} BTC)`;
  const stamp =
    recent && hacker.lastGraphActivityAt ? ` · ${formatActivityStamp(hacker.lastGraphActivityAt)}` : "";
  const suffix = recent ? activitySuffix(hacker) : "";
  return recent ? `● ${name} ${btc}${stamp}${suffix}` : `${name} ${btc}`;
}

export function groupHackersBySource(hackers: Hacker[]): HackerGroup[] {
  const bySource = new Map<string, Hacker[]>();
  for (const h of hackers) {
    const src = h.source ?? "unknown";
    const bucket = bySource.get(src);
    if (bucket) bucket.push(h);
    else bySource.set(src, [h]);
  }

  const groups: HackerGroup[] = [];
  for (const [source, items] of bySource) {
    if (items.length === 0) continue;
    const sorted = [...items].sort((a, b) => b.totalReceivedSats - a.totalReceivedSats);
    const totalReceivedSats = sorted.reduce((sum, h) => sum + h.totalReceivedSats, 0);
    groups.push({
      source,
      label: formatSourceLabel(source),
      totalReceivedSats,
      items: sorted,
    });
  }

  groups.sort((a, b) => {
    if (b.totalReceivedSats !== a.totalReceivedSats) {
      return b.totalReceivedSats - a.totalReceivedSats;
    }
    return a.label.localeCompare(b.label);
  });

  return groups;
}

function groupHackersByHackAndSource(
  hackers: Hacker[],
  excludeAddresses: ReadonlySet<string>,
): HackerDropdownHackSection[] {
  const byHack = new Map<string, Hacker[]>();
  for (const h of hackers) {
    if (excludeAddresses.has(h.address)) continue;
    if ((h.source ?? "") === X_SOURCE) continue;
    const hackId = h.hackId ?? "coldcard";
    const bucket = byHack.get(hackId);
    if (bucket) bucket.push(h);
    else byHack.set(hackId, [h]);
  }

  const sections: HackerDropdownHackSection[] = [];
  for (const hack of HACK_ORDER) {
    const items = byHack.get(hack.id);
    if (!items || items.length === 0) continue;
    const sourceGroups: HackerDropdownGroup[] = [];
    for (const group of groupHackersBySource(items)) {
      if (group.items.length === 0) continue;
      sourceGroups.push({
        source: group.source,
        label: group.label,
        items: group.items,
      });
    }
    if (sourceGroups.length === 0) continue;
    sections.push({
      hackId: hack.id,
      label: hack.label,
      sourceGroups,
    });
  }
  return sections;
}

export function groupHackersForDropdown(
  hackers: Hacker[],
  recentHackers: RecentHackerEntry[],
  limit = 5,
): HackerDropdownSections {
  const recentByAddress = new Map(recentHackers.map((entry) => [entry.address, entry]));
  const cap = Math.max(1, Math.floor(limit));
  const ranked = hackers
    .map((hacker) => ({
      hacker,
      at: hacker.lastGraphActivityAt ?? recentByAddress.get(hacker.address)?.at ?? null,
    }))
    .filter((row): row is { hacker: Hacker; at: string } => row.at != null)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, cap);
  const recentAddresses = new Set(ranked.map((row) => row.hacker.address));
  const recentItems = ranked.map((row) =>
    row.hacker.lastGraphActivityAt
      ? row.hacker
      : { ...row.hacker, lastGraphActivityAt: row.at },
  );

  const recent: HackerDropdownGroup | null =
    recentItems.length > 0
      ? {
          source: RECENT_GROUP_SOURCE,
          label: "Last activity",
          items: recentItems,
        }
      : null;

  const xItems = hackers.filter(
    (h) => (h.source ?? "") === X_SOURCE && !recentAddresses.has(h.address),
  );
  const xGrouped = groupHackersBySource(xItems);
  const xGroup: HackerDropdownGroup | null =
    xGrouped.length > 0
      ? { source: xGrouped[0]!.source, label: xGrouped[0]!.label, items: xGrouped[0]!.items }
      : null;

  return {
    recent,
    hackSections: groupHackersByHackAndSource(hackers, recentAddresses),
    xGroup,
  };
}

/** Flat list for keyboard navigation: recent, hack sections, then the X group. */
export function flattenHackersForNav(sections: HackerDropdownSections): Hacker[] {
  const out: Hacker[] = [];
  if (sections.recent) out.push(...sections.recent.items);
  for (const hack of sections.hackSections) {
    for (const group of hack.sourceGroups) {
      out.push(...group.items);
    }
  }
  if (sections.xGroup) out.push(...sections.xGroup.items);
  return out;
}

/** @deprecated Use groupHackersForDropdown + flattenHackersForNav */
export function flattenHackerDropdownGroups(sections: HackerDropdownSections): Hacker[] {
  return flattenHackersForNav(sections);
}
