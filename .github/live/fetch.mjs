// The site's own fetcher. Official pages that give web pages no permission to read them (FAA airport status,
// Microsoft 365 and Azure, AWS Health, Apple, NOAA tsunami bulletins) and the whole world's aircraft (OpenSky) are read
// here every few minutes and saved, raw, on this repository's `live` branch, which the site reads from
// raw.githubusercontent.com when its relay has no route for them. Node 20+, no packages.
// It also reads the news outlets whose feeds web pages may not read (BBC, CBC, Sky News, UN News, WHO, Al Jazeera and the
// country desks) every 5 minutes and saves their headlines in wire.json, so the page's news moves between data runs.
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
// Outlets whose feeds give web pages no permission: outlet id (the page's news/wire.js SITE list), name, feeds. desk: a
// country desk (the data run's engine/feeds.js desk feeds), whose headlines never start an incident on the page.
export const WIRE = [
  ["bbc", "BBC", ["https://feeds.bbci.co.uk/news/world/rss.xml", "https://feeds.bbci.co.uk/news/world/africa/rss.xml", "https://feeds.bbci.co.uk/news/world/asia/rss.xml", "https://feeds.bbci.co.uk/news/world/middle_east/rss.xml"]],
  ["aljazeera", "Al Jazeera", ["https://www.aljazeera.com/xml/rss/all.xml"]],
  ["cbc", "CBC", ["https://www.cbc.ca/webfeed/rss/rss-world"]],
  ["skynews", "Sky News", ["https://feeds.skynews.com/feeds/rss/world.xml"]],
  ["un", "UN News", ["https://news.un.org/feed/subscribe/en/news/all/rss.xml", "https://news.un.org/feed/subscribe/en/news/region/africa/feed/rss.xml", "https://news.un.org/feed/subscribe/en/news/region/asia-pacific/feed/rss.xml", "https://news.un.org/feed/subscribe/en/news/region/middle-east/feed/rss.xml"]],
  ["who", "WHO", ["https://www.who.int/rss-feeds/news-english.xml"]],
  ["tribune-pk", "Express Tribune", ["https://tribune.com.pk/feed/home"], true],
  ["africanews", "Africanews", ["https://www.africanews.com/feed/rss"], true],
  ["rfi", "RFI", ["https://www.rfi.fr/en/rss", "https://www.rfi.fr/en/africa/rss"], true],
  ["lemonde", "Le Monde", ["https://www.lemonde.fr/en/international/rss_full.xml"], true],
  ["irrawaddy", "The Irrawaddy", ["https://www.irrawaddy.com/feed"], true],
  ["myanmar-now", "Myanmar Now", ["https://myanmar-now.org/en/feed/"], true],
  ["ethiopia-observer", "Ethiopia Observer", ["https://www.ethiopiaobserver.com/feed/"], true],
  ["premium-times", "Premium Times", ["https://www.premiumtimesng.com/feed"], true],
  ["haitilibre", "HaitiLibre", ["https://www.haitilibre.com/rss-flash-en.xml"], true],
];
const WIRE_KEEP = 48 * 3600e3, WIRE_PER = 40;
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
// An RSS 2.0 / RSS 1.0 / Atom reader with no DOM (the same as the site's banks/parse.js parseFeed)
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…" };
const ent = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m);
const decode = (s) => ent(ent(String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"))).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const tag = (b, names) => { for (const n of names) { const m = b.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i")); if (m) return m[1]; } return ""; };
export function parseFeed(xml) {
  const out = [];
  for (const b of xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || []) {
    const title = decode(tag(b, ["title"]));
    let url = decode(tag(b, ["link"]));
    if (!url) { const m = b.match(/<link[^>]*href="([^"]+)"/i); if (m) url = decode(m[1]); }
    if (!url) { const m = b.match(/rdf:about="([^"]+)"/i); if (m) url = m[1]; }
    const ms = Date.parse(decode(tag(b, ["pubDate", "dc:date", "updated", "published", "dcterms:issued", "dcterms:created"])));
    if (title && /^https?:\/\//.test(url)) out.push({ title: title.slice(0, 300), url, t: Number.isFinite(ms) ? new Date(ms).toISOString() : null, text: decode(tag(b, ["description", "summary", "content"])).slice(0, 200) });
  }
  return out;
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

// the news outlets: each outlet's newest headlines from the last 48 hours; an outlet that fails keeps its last good list
const oldWire = readJson(join(prev, "wire.json"))?.feeds || {};
const wire = { at: bundle.at, feeds: {} };
await Promise.all(WIRE.map(async ([id, name, urls, desk]) => {
  const res = await Promise.allSettled(urls.map(async (u) => { const r = await get(u, 15000); if (r.status >= 400) throw new Error(`answered ${r.status}`); return parseFeed(r.body); }));
  const now = Date.now(), seen = new Set(), items = [];
  for (const r of res) if (r.status === "fulfilled") for (const x of r.value) {
    const ms = Date.parse(x.t);
    if (!Number.isFinite(ms) || now - ms > WIRE_KEEP || ms > now + 600e3 || seen.has(x.url)) continue;
    seen.add(x.url); items.push(x);
  }
  items.sort((a, b) => (a.t < b.t ? 1 : -1));
  const errs = res.filter((r) => r.status === "rejected").map((r) => String(r.reason?.message || r.reason));
  const f = { name, ...(desk ? { desk: true } : {}) };
  if (res.some((r) => r.status === "fulfilled")) wire.feeds[id] = { ...f, at: bundle.at, items: items.slice(0, WIRE_PER * urls.length), ...(errs.length ? { error: errs[0] } : {}) };
  else if (oldWire[id]?.items?.length) wire.feeds[id] = { ...oldWire[id], stale: true, error: errs[0] };
  else wire.feeds[id] = { ...f, error: errs[0], items: [] };
}));
writeFileSync(join(out, "wire.json"), JSON.stringify(wire));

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
  wire: Object.fromEntries(WIRE.map(([id]) => [id, wire.feeds[id]?.stale ? `kept older copy: ${wire.feeds[id].error}` : wire.feeds[id]?.error ? `${wire.feeds[id].items.length} (${wire.feeds[id].error})` : wire.feeds[id]?.items.length])),
  worldAt: world.at, worldN: world.n, worldError: world.error, worldTriedAt: world.triedAt };
writeFileSync(join(out, "meta.json"), JSON.stringify(summary, null, 1));
console.log(JSON.stringify(summary));
