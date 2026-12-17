// The site's own fetcher. Official pages that give web pages no permission to read them (FAA airport status,
// Microsoft 365 and Azure, AWS Health, Apple, NOAA tsunami bulletins) and the whole world's aircraft (OpenSky) are read
// here every few minutes and saved, raw, on this repository's `live` branch, which the site reads from
// raw.githubusercontent.com when its relay has no route for them. Node 20+, no packages.
// Usage: node fetch.mjs <out dir> [<previous dir>]
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] || "out", prev = process.argv[3] || "prev";
mkdirSync(out, { recursive: true });
const UA = "Mozilla/5.0 (compatible; FeedReader/1.0)";
// key, address: the same list and keys as the relay's status bundle (proxy/worker.js STATUS), so the page parses both alike
export const STATUS = [
  ["faa", "https://nasstatus.faa.gov/api/airport-status-information"],
  ["m365", "https://status.cloud.microsoft/api/posts/m365Consumer"],
  ["m365admin", "https://status.cloud.microsoft/api/posts/mac"],
  ["azure", "https://status.cloud.microsoft/api/posts/azure"],
  ["azurefeed", "https://azure.status.microsoft/en-us/status/feed/"],
  ["awshealth", "https://health.aws.amazon.com/public/currentevents"],
  ["apple", "https://www.apple.com/support/systemstatus/data/system_status_en_US.js"],
  ["tsunamiPAAQ", "https://www.tsunami.gov/events/xml/PAAQAtom.xml"],
  ["tsunamiPHEB", "https://www.tsunami.gov/events/xml/PHEBAtom.xml"],
];
// OpenSky lets an anonymous reader 400 credits a day and the whole world costs 4: one picture every 15 minutes is 384
const WORLD = "https://opensky-network.org/api/states/all", WORLD_EVERY = 15 * 60e3 - 30e3;

// text of an answer whatever its encoding (AWS Health answers UTF-16 with a byte-order mark)
function bodyText(buf) {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b.subarray(2));
  return new TextDecoder().decode(b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? b.subarray(3) : b);
}
async function get(url, ms = 20000) {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "*/*" }, signal: AbortSignal.timeout(ms) });
  return { status: r.status, date: r.headers.get("date"), body: bodyText(await r.arrayBuffer()) };
}
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

const old = readJson(join(prev, "status.json")) || {};
const bundle = { at: new Date().toISOString() };
await Promise.all(STATUS.map(async ([k, url]) => {
  try {
    const r = await get(url);
    // a refusal or an outage keeps the last good copy (with its own time), so one bad minute never empties a list
    if (r.status >= 400 && old[k]?.body && old[k].status < 400) bundle[k] = { ...old[k], stale: true, error: `answered ${r.status}` };
    else bundle[k] = { status: r.status, date: r.date, at: bundle.at, body: r.body.slice(0, 400000) };
  } catch (e) { bundle[k] = old[k]?.body ? { ...old[k], stale: true, error: String(e?.message || e) } : { error: String(e?.message || e) }; }
}));
writeFileSync(join(out, "status.json"), JSON.stringify(bundle));

// the world picture: kept from the last run until it is due again (or the last try failed)
const meta = readJson(join(prev, "meta.json")) || {};
let world = { at: meta.worldAt || null, n: meta.worldN || 0, error: meta.worldError || null, triedAt: meta.worldTriedAt || null };
const due = !world.triedAt || Date.now() - Date.parse(world.triedAt) >= WORLD_EVERY;
if (due) {
  world.triedAt = bundle.at;
  try {
    const r = await get(WORLD, 40000);
    const j = r.status === 200 ? JSON.parse(r.body) : null;
    if (j && Array.isArray(j.states) && j.states.length > 500) {
      // only the fields the page reads, positions to 4 decimals (11 m): about half the size of OpenSky's own answer
      const states = j.states.map((s) => [s[0], s[1], s[2], s[3], s[4], s[5] == null ? null : +s[5].toFixed(4), s[6] == null ? null : +s[6].toFixed(4), s[7], s[8], s[9], s[10], s[11], null, s[13], s[14]]);
      writeFileSync(join(out, "opensky.json"), JSON.stringify({ time: j.time, fetched_at: bundle.at, states }));
      world = { at: bundle.at, n: states.length, error: null, triedAt: bundle.at };
    } else world.error = `answered ${r.status}${j ? ` with ${j.states?.length ?? 0} aircraft` : ""}`;
  } catch (e) { world.error = String(e?.message || e); }
}
if (!existsSync(join(out, "opensky.json")) && existsSync(join(prev, "opensky.json"))) copyFileSync(join(prev, "opensky.json"), join(out, "opensky.json"));
const summary = { at: bundle.at, sources: Object.fromEntries(STATUS.map(([k]) => [k, bundle[k]?.stale ? `kept older copy: ${bundle[k].error}` : bundle[k]?.error ? `failed: ${bundle[k].error}` : bundle[k]?.status])),
  worldAt: world.at, worldN: world.n, worldError: world.error, worldTriedAt: world.triedAt };
writeFileSync(join(out, "meta.json"), JSON.stringify(summary, null, 1));
console.log(JSON.stringify(summary));
