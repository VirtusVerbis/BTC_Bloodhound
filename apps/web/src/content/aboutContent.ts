export interface ExternalLink {
  label: string;
  url: string;
  description?: string;
}

export interface ApiReference {
  name: string;
  baseUrl: string;
  docsUrl: string;
}

export interface KeyboardCommand {
  key: string;
  description: string;
}

export const openSourceRepoUrl = "https://github.com/VirtusVerbis/BTC_Bloodhound";

export const relatedSitesLinks: ExternalLink[] = [
  {
    label: "bitcoinpunchup.com",
    url: "https://bitcoinpunchup.com",
    description: "BTC Price Visualizer",
  },
  {
    label: "bitcoinmidnight.com",
    url: "https://bitcoinmidnight.com",
    description: "BTC Price, Open Interest Interactive Craps",
  },
];

export const contactLinks: ExternalLink[] = [
  {
    label: "YouTube",
    url: "https://www.youtube.com/@VirtusVerbis",
  },
  {
    label: "Rumble",
    url: "https://rumble.com/c/c-6719426",
  },
  {
    label: "Fountain",
    url: "https://fountain.fm/virtusverbis",
  },
  {
    label: "X (@VirtusVerbis)",
    url: "https://x.com/VirtusVerbis",
  },
];

export const disclaimerItems = [
  "This website is for visual reference only and does not guarantee any accuracy whatsoever.",
  "Data is scraped and aggregated from public web sources.",
  "The purpose of this project is to track where Coldcard-hacked bitcoin went.",
];

export const purposeText =
  "Bitcoin Bloodhound maps consolidation addresses, victim inputs, and downstream flows from the 2026 Coldcard entropy exploit. It is an exploratory on-chain visualization tool, not a forensic or legal record.";

export const keyboardCommands: KeyboardCommand[] = [
  { key: "[", description: "Zoom out the graph." },
  { key: "]", description: "Zoom in the graph." },
  { key: "Page Up", description: "Select the previous hacker in the dropdown (stops at the top entry)." },
  { key: "Page Down", description: "Select the next hacker in the dropdown (stops at the bottom entry)." },
];

export const hackCoverageLinks: ExternalLink[] = [
  {
    label: "Coinkite — Coldcard Security Advisory",
    url: "https://blog.coinkite.com/coldcard-mk3-seed-generation-warning/",
  },
  {
    label: "Coinkite — Technical Deep Dive into the Entropy Issue",
    url: "https://blog.coinkite.com/entropy-technical-backgrounder/",
  },
  {
    label: "Rob Hamilton (X) — Urgent security advisory",
    url: "https://x.com/Rob1Ham/status/2083936334511538368",
  },
  {
    label: "Chainalysis (X) — Coldcard hack analysis",
    url: "https://x.com/chainalysis/status/2083258384396996713",
  },
  {
    label: "Calle (X) — Bitcoin Red Team post-incident security work",
    url: "https://x.com/callebtc/status/2085035257477190080",
  },
  {
    label: "Block Engineering — Predictable RNG fallback analysis",
    url: "https://engineering.block.xyz/blog/predictable-rng-fallback-and-32-bit-reseed-in-coldcard-firmware",
  },
  {
    label: "Wizardsardine — Coldcard: the technical autopsy of an entropy failure",
    url: "https://wizardsardine.com/blog/coldcard-vuln-deep-dive/",
  },
  {
    label: "Praveen Perera (X) — Inside Wave 1: tracing the Coldcard drain",
    url: "https://x.com/PraveenPerera/status/2087936252230140278",
  },
  {
    label: "Praveen Perera — Inside Wave 1: tracing the attacker’s steps through the Coldcard drain",
    url: "https://praveenperera.com/blog/coldcard-mk3-weak-rng-wave1/",
  },
  {
    label: "James O'Beirne — CKTRIPWIRE honeypot scoreboard",
    url: "https://cktripwire.com/",
  },
];

export const dataSourceLinks: ExternalLink[] = [
  {
    label: "coldcardwatch.com",
    url: "https://coldcardwatch.com",
    description: "Collector and victim address lists synced periodically.",
  },
  {
    label: "Coldcard Sweep Watch",
    url: "https://coldcard-watch.vercel.app",
    description: "Wave 3 vault addresses and collector (“where the money is”) addresses synced periodically.",
  },
  {
    label: "Coldcard Hack Tracker",
    url: "https://coldcard-hack-tracker.vercel.app",
    description: "Watched holding/collector addresses from snapshot.json synced periodically.",
  },
  {
    label: "Bitquery Coldcard Hack",
    url: "https://bitquery.io/coldcard-hack/",
    description: "Attacker-controlled Coldcard hack addresses synced periodically.",
  },
  {
    label: "Bitquery Binance Hack",
    url: "https://bitquery.io/investigations/binance-hack",
    description:
      "On-chain investigation of the October 2026 Binance hack, used to identify this tracker's Bitcoin hacker address.",
  },
  {
    label: "dsbaars gist — public hacker address seed list",
    url: "https://gist.github.com/dsbaars/0a4f9e2d1f587a78f4a89a9a45e3b700",
    description: "Initial consolidation addresses loaded at indexer seed time.",
  },
];

export const dataSourceNote =
  "The background indexer actively sources coldcardwatch.com, coldcard-watch.vercel.app, coldcard-hack-tracker.vercel.app, and bitquery.io on a cron schedule. Additional victim and downstream addresses are inferred on-chain using blockchain API data.";

export const MONITORED_SITE_SOURCE_IDS: Record<string, string> = {
  "coldcard-watch.vercel.app": "coldcard_sweep_watch",
  "coldcard-hack-tracker.vercel.app": "coldcard_hack_tracker",
  "coldcardwatch.com": "coldcardwatch",
  "bitquery.io": "bitquery_coldcard",
};

export function monitoredSiteHasPollError(
  host: string,
  sources: ReadonlyArray<{ source: string; lastError?: string | null }> | undefined,
): boolean {
  const sourceId = MONITORED_SITE_SOURCE_IDS[host];
  if (!sourceId || !sources) return false;
  const row = sources.find((s) => s.source === sourceId);
  return Boolean(row?.lastError);
}

export const monitoredExternalSites = [
  {
    host: "coldcard-watch.vercel.app",
    label: "Coldcard Sweep Watch",
    url: "https://coldcard-watch.vercel.app",
  },
  {
    host: "coldcard-hack-tracker.vercel.app",
    label: "Coldcard Hack Tracker",
    url: "https://coldcard-hack-tracker.vercel.app",
  },
  {
    host: "coldcardwatch.com",
    label: "coldcardwatch.com",
    url: "https://coldcardwatch.com",
  },
  {
    host: "bitquery.io",
    label: "Bitquery Coldcard Hack",
    url: "https://bitquery.io/coldcard-hack/",
  },
];

export const monitoringIntro =
  "A background indexer continuously polls blockchain APIs and public tracker sites. The header Monitoring indicator shows when activity was last observed — the most recent of a successful chain API response, an external tracker sync, or a completed indexer job.";

export const apiReferences: ApiReference[] = [
  {
    name: "Blockstream Esplora",
    baseUrl: "https://blockstream.info/api",
    docsUrl: "https://github.com/Blockstream/esplora/blob/master/API.md",
  },
  {
    name: "Mempool Space",
    baseUrl: "https://mempool.space/api",
    docsUrl: "https://mempool.space/docs/api/rest",
  },
];
