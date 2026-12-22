// `npm run nyc-startups`: builds server/jobs/nycStartups.json, the startups on the NYC startup map
// (Manhattan and Brooklyn only), and adds their job boards to companies.json so the daily feed
// keeps their roles fresh.
//
// Where each fact comes from (every company keeps a `sources` list so the app can say so):
//  - The company list: yc-oss/api (a mirror of YC's public directory), active startups that list New York
//    (name, logo, one-liner, YC batch, stage, team size), plus the public portfolio pages of well-known
//    VCs and accelerators (BACKERS below). A portfolio company is kept only if it's clearly a real NYC
//    startup: its site loads on its own domain (not parked, not redirected to an acquirer), it isn't a
//    public company (Wikidata), it has an office confirmed in Manhattan / Brooklyn or NYC roles on its
//    job board, and, if an accelerator is its only backer, it's hiring or has a second backer.
//  - Office address, careers email, phone, careers page and job board: the company's own website
//    (home page, then its contact / careers / about pages), including schema.org data in the page.
//  - OpenStreetMap offices in Manhattan and Brooklyn (Overpass API), matched by website, fill in the
//    address, phone or email when the site doesn't say.
//  - Every address is checked with the US Census geocoder, which also gives the county: only
//    New York County (Manhattan) and Kings County (Brooklyn) stay on the map.
//  - Roles: the company's Greenhouse, Lever or Ashby board (public APIs).
// Nothing is guessed: a field the sources don't have stays empty.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classify, isRemoteOrNyc, startupLevel, isRelevant, cleanText, normalizeUrl } from "../server/jobs/classify.js";
import { boardOf } from "../server/jobs/sources/discovered.js";
import { PROVIDERS } from "../server/jobs/sources/ats.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(root, "server", "jobs", "nycStartups.json");
const COMPANIES = path.join(root, "server", "jobs", "companies.json");
// Office addresses found by web search (Claude Code, with the page each came from) for startups whose
// own site and OpenStreetMap give none. Still checked with the Census geocoder like every address.
const LOOKUPS = path.join(root, "server", "jobs", "nycAddressLookups.json");
const lookups = fs.existsSync(LOOKUPS) ? JSON.parse(fs.readFileSync(LOOKUPS, "utf8")) : {};
const YC = "https://yc-oss.github.io/api/companies/all.json";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";
const COUNTIES = { "061": "Manhattan", "047": "Brooklyn" };
const args = new Set(process.argv.slice(2));
const LIMIT = Number(process.argv.find((a) => a.startsWith("--limit="))?.split("=")[1]) || Infinity;

const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const domainOf = (url) => {
  try {
    return new URL(/^https?:/i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
};

async function get(url, { json = false, timeoutMs = 12000, maxBytes = 2_000_000 } = {}) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: json ? "application/json" : "text/html,application/xhtml+xml" },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    if (json) return await res.json();
    const type = res.headers.get("content-type") || "";
    if (!/html|text/i.test(type)) return null;
    const text = await res.text();
    return { url: res.url, html: text.slice(0, maxBytes) };
  } catch {
    return null;
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
        if (++done % 25 === 0) process.stdout.write(`  ${done}/${items.length}\n`);
      }
    }),
  );
  return out;
}

// ---------- reading a website ----------

const decode = (s) =>
  s
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;|&rsquo;/g, "'")
    .replace(/&#64;|&#x40;/g, "@")
    .replace(/&[a-z]+;/g, " ");

function pageText(html) {
  return decode(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, ", ")
      .replace(/<\/(p|div|li|span|h\d|address|td)>/gi, " | ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function links(html, base) {
  const out = [];
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      out.push({ href: new URL(decode(m[1]), base).href, text: pageText(m[2]).slice(0, 80) });
    } catch {
      // bad href
    }
  }
  return out;
}

/** schema.org data (JSON-LD): addresses, phones, emails. */
function jsonLd(html) {
  const found = { addresses: [], phones: [], emails: [] };
  const walk = (v) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach(walk);
    const a = v.address;
    if (a && typeof a === "object" && !Array.isArray(a) && (a.streetAddress || a.postalCode)) {
      found.addresses.push([a.streetAddress, a.addressLocality, a.addressRegion, a.postalCode].filter(Boolean).join(", "));
    } else if (typeof a === "string") found.addresses.push(a);
    if (typeof v.telephone === "string") found.phones.push(v.telephone);
    if (typeof v.email === "string") found.emails.push(v.email.replace(/^mailto:/i, ""));
    Object.values(v).forEach(walk);
  };
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      walk(JSON.parse(m[1].trim()));
    } catch {
      // not valid JSON
    }
  }
  return found;
}

// "... 123 Main St, Floor 4, New York, NY 10001" / "Brooklyn, NY 11201"
const CITY_ZIP = /(New York|Brooklyn|NYC|Manhattan|NY)\s*,?\s*(?:NY|New York)\.?\s*,?\s*(1[01]\d{3})\b/g;
const STREET_START = /\b\d{1,5}[A-Za-z]?(?:-\d{1,3})?\s+(?!New York\b|Brooklyn\b)(?:[NSEW]\.?\s+)?[A-Z0-9][A-Za-z0-9.'’]*/g;
function textAddresses(text) {
  const out = [];
  for (const m of text.matchAll(CITY_ZIP)) {
    const before = text.slice(Math.max(0, m.index - 90), m.index);
    const tail = before.split(/\s\|\s|[•·©]/).pop();
    const starts = [...tail.matchAll(STREET_START)];
    if (!starts.length) continue;
    const street = tail
      .slice(starts[0].index)
      .replace(/[\s,|]+$/, "")
      .trim();
    if (street.length < 5 || street.length > 80) continue;
    out.push(`${street}, ${m[1] === "Brooklyn" ? "Brooklyn" : "New York"}, NY ${m[2]}`);
  }
  return out;
}

const BAD_EMAIL = /\.(png|jpe?g|gif|svg|webp|css|js)$|example\.|sentry|wixpress|@domain|@email|yourname|noreply|no-reply|privacy|legal|abuse|security|dmca|unsubscribe|press@|media@|billing|invoice|support@|help@/i;
const CAREER_EMAIL = /^(careers?|jobs?|recruit(ing|ment)?|talent|hiring|join|people|hr|work)@/i;
const GENERAL_EMAIL = /^(hello|hi|contact|info|team|founders?|hey|general|office|inquiries)@/i;
function emailsIn(html, domain) {
  const all = new Set();
  for (const m of decode(html).matchAll(/(?:mailto:)?([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi)) {
    const e = m[1].toLowerCase().replace(/\.$/, "");
    if (!BAD_EMAIL.test(e)) all.add(e);
  }
  // Only the company's own addresses (or its root domain's).
  const base = domain.split(".").slice(-2).join(".");
  return [...all].filter((e) => e.split("@")[1].endsWith(base));
}

const PHONE = /(?:\+?1[\s.-]?)?\(?([2-9]\d{2})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/;
function phonesIn(html) {
  const out = [];
  for (const m of html.matchAll(/href=["']tel:([^"']+)["']/gi)) {
    const p = decode(m[1]).match(PHONE);
    if (p) out.push(`(${p[1]}) ${p[2]}-${p[3]}`);
  }
  return out;
}
const fmtPhone = (s) => {
  const p = String(s).match(PHONE);
  return p ? `(${p[1]}) ${p[2]}-${p[3]}` : null;
};

const CAREERS_LINK = /\b(careers?|jobs|join(-|\s)?(us|the team|our team)?|we'?re hiring|work (with|at) us|open roles|hiring)\b/i;
const CONTACT_LINK = /\b(contact|about|company|office|locations?)\b/i;
const LEGAL_LINK = /\b(privacy|terms|legal|imprint)\b/i;

const PARKED = /domain (is )?for sale|buy this domain|this domain may be for sale|parked (free|domain)|sedoparking|hugedomains|dan\.com|godaddy\.com\/forsale|afternic/i;
const NYC_TEXT = /\b(New York|NYC|Brooklyn|Manhattan)\b/;

/** Reads a site. `quick`: stop after the home page unless it mentions New York or links a job board. */
async function readSite(website, { quick = false } = {}) {
  const domain = domainOf(website);
  if (!domain) return null;
  const home = await get(`https://${domain}`) || await get(`https://www.${domain}`) || await get(website);
  if (!home) return { domain, reachable: false };
  const finalHost = domainOf(home.url) || domain;
  const root = (d) => d.split(".").slice(-2).join(".");
  const homeText = pageText(home.html);
  const meta = (re) => decode(home.html.match(re)?.[1] || "").trim();
  const info = {
    title: meta(/<title[^>]*>([^<]{1,200})<\/title>/i),
    siteName: meta(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']{1,100})/i) || meta(/<meta[^>]+content=["']([^"']{1,100})["'][^>]+property=["']og:site_name/i),
    description: meta(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{1,400})/i) || meta(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']{1,400})/i),
    redirected: root(finalHost) !== root(domain),
    parked: PARKED.test(home.html.slice(0, 200000)) || homeText.length < 40,
    mentionsNyc: NYC_TEXT.test(homeText),
  };
  if (quick && !info.mentionsNyc && !links(home.html, home.url).some((l) => boardOf(l.href)))
    return { domain, reachable: true, ...info, addresses: [], emails: [], phones: [], careersUrl: null, board: null, shallow: true };
  const pages = [home];
  const homeLinks = links(home.html, home.url);
  const sameSite = (u) => domainOf(u)?.endsWith(domain.split(".").slice(-2).join("."));
  const careersLink =
    homeLinks.find((l) => boardOf(l.href)) ||
    homeLinks.find((l) => sameSite(l.href) && (CAREERS_LINK.test(l.text) || /\/(careers?|jobs|join)(\/|$|\?)/i.test(new URL(l.href).pathname)));
  const contactLink = homeLinks.find((l) => sameSite(l.href) && (CONTACT_LINK.test(l.text) || /\/(contact|about)(-us)?(\/|$)/i.test(new URL(l.href).pathname)));
  const legalLinks = homeLinks.filter((l) => sameSite(l.href) && (LEGAL_LINK.test(l.text) || /\/(privacy|terms|legal)/i.test(new URL(l.href).pathname))).map((l) => l.href);
  const extra = [
    careersLink && !boardOf(careersLink.href) ? careersLink.href : null,
    contactLink?.href || `https://${domain}/contact`,
    ...(legalLinks.length ? legalLinks.slice(0, 2) : [`https://${domain}/privacy`, `https://${domain}/terms`]),
  ].filter(Boolean);
  for (const u of [...new Set(extra)].slice(0, 5)) {
    if (u === home.url) continue;
    const p = await get(u);
    if (p) pages.push(p);
  }

  const result = { domain, reachable: true, ...info, addresses: [], emails: [], phones: [], careersUrl: careersLink?.href || null, board: null };
  for (const p of pages) {
    const ld = jsonLd(p.html);
    result.addresses.push(...ld.addresses.filter((a) => /\b1[01]\d{3}\b/.test(a)), ...textAddresses(pageText(p.html)));
    result.emails.push(...emailsIn(p.html, domain), ...ld.emails.filter((e) => e.includes("@")).map((e) => e.toLowerCase()));
    result.phones.push(...phonesIn(p.html), ...ld.phones.map(fmtPhone).filter(Boolean));
    for (const l of links(p.html, p.url)) {
      const b = boardOf(l.href);
      if (b && !result.board) result.board = b;
      if (!result.careersUrl && CAREERS_LINK.test(l.text) && sameSite(l.href)) result.careersUrl = l.href;
    }
    // Ashby / Greenhouse embeds on a careers page.
    if (!result.board) {
      const m = p.html.match(/jobs\.ashbyhq\.com\/([\w.-]+)/i) || p.html.match(/boards(?:-api)?\.greenhouse\.io\/(?:v1\/boards\/|embed\/job_board\?for=)?([\w-]+)/i);
      if (m) result.board = /ashby/i.test(m[0]) ? { provider: "ashby", slug: m[1].toLowerCase() } : { provider: "greenhouse", slug: m[1].toLowerCase() };
    }
  }
  result.addresses = [...new Set(result.addresses.map((a) => a.replace(/\s+/g, " ").trim()))];
  result.emails = [...new Set(result.emails)];
  result.phones = [...new Set(result.phones)];
  return result;
}

// ---------- OpenStreetMap offices in Manhattan + Brooklyn ----------

const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://overpass.private.coffee/api/interpreter"];
async function osmOffices() {
  const q = `[out:json][timeout:180];
area["wikidata"="Q11299"]->.m; area["wikidata"="Q18419"]->.b;
(nwr(area.m)["office"]["name"]; nwr(area.b)["office"]["name"];
 nwr(area.m)["office"]["website"]; nwr(area.b)["office"]["website"];);
out center tags;`;
  for (const url of [...OVERPASS, ...OVERPASS]) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "TepobabyNycStartupMap/1.0" },
        body: "data=" + encodeURIComponent(q),
        signal: AbortSignal.timeout(200000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const byDomain = new Map();
      const byName = new Map();
      for (const e of data.elements || []) {
        const t = e.tags || {};
        const street = [t["addr:housenumber"], t["addr:street"]].filter(Boolean).join(" ");
        const place = {
          lat: e.lat ?? e.center?.lat,
          lon: e.lon ?? e.center?.lon,
          address: street && t["addr:postcode"] ? `${street}, ${t["addr:city"] || "New York"}, NY ${t["addr:postcode"]}` : null,
          phone: fmtPhone(t.phone || t["contact:phone"] || ""),
          email: (t.email || t["contact:email"] || "").toLowerCase() || null,
        };
        const d = domainOf(t.website || t["contact:website"] || "");
        if (d) byDomain.set(d, place);
        if (t.name) byName.set(squash(t.name), place);
      }
      console.log(`OpenStreetMap: ${byDomain.size} offices with a website, ${byName.size} named offices in Manhattan + Brooklyn`);
      return { byDomain, byName };
    } catch (err) {
      console.warn(`OpenStreetMap lookup failed at ${new URL(url).host}:`, err.message.slice(0, 80));
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  return { byDomain: new Map(), byName: new Map() };
}

// ---------- US Census geocoder ----------

async function geocode(address) {
  const u = `https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress?address=${encodeURIComponent(address)}&benchmark=Public_AR_Current&vintage=Current_Current&layers=Counties&format=json`;
  const d = await get(u, { json: true, timeoutMs: 20000 });
  const m = d?.result?.addressMatches?.[0];
  if (!m) return null;
  const county = m.geographies?.Counties?.[0];
  return { lat: m.coordinates.y, lon: m.coordinates.x, matched: m.matchedAddress, borough: county?.STATE === "36" ? COUNTIES[county.COUNTY] || null : null };
}

/** Which county a point is in (for OpenStreetMap points without an address). */
async function countyAt(lat, lon) {
  const u = `https://geocoding.geo.census.gov/geocoder/geographies/coordinates?x=${lon}&y=${lat}&benchmark=Public_AR_Current&vintage=Current_Current&layers=Counties&format=json`;
  const d = await get(u, { json: true, timeoutMs: 20000 });
  const c = d?.result?.geographies?.Counties?.[0];
  return c?.STATE === "36" ? COUNTIES[c.COUNTY] || null : null;
}

// ---------- job boards ----------

async function probeBoard(c, domain) {
  const names = [...new Set([c.slug, squash(c.name), domain?.split(".")[0]].filter(Boolean))];
  for (const slug of names) {
    for (const provider of ["ashby", "greenhouse", "lever"]) {
      const d = await get(PROVIDERS[provider].url(slug), { json: true, timeoutMs: 10000 });
      const jobs = d ? PROVIDERS[provider].jobs(d) : [];
      if (!jobs.length) continue;
      if (provider === "greenhouse") {
        const b = await get(`https://boards-api.greenhouse.io/v1/boards/${slug}`, { json: true });
        if (b?.name && !squash(b.name).includes(squash(c.name).slice(0, 6)) && !squash(c.name).includes(squash(b.name).slice(0, 6))) continue;
      }
      return { provider, slug };
    }
  }
  return null;
}

async function rolesFrom(board) {
  const p = PROVIDERS[board.provider];
  const d = await get(p.url(board.slug), { json: true, timeoutMs: 20000 });
  if (!d) return null;
  const jobs = p.jobs(d).map(p.map);
  const nyc = jobs.filter((j) => /new york|nyc|brooklyn|manhattan/i.test(j.location || "")).length;
  const early = [];
  for (const j of jobs) {
    const title = cleanText(j.title);
    if (!isRelevant(title)) continue;
    const stated = classify(title);
    const level = stated || startupLevel(title);
    if (level !== "entry" && level !== "internship") continue;
    if (j.location && !isRemoteOrNyc(j.location) && !/united states|\bUS\b|USA|anywhere/i.test(j.location)) continue;
    early.push({ title, url: normalizeUrl(j.url), location: cleanText(j.location) || "", level, labeled: !!stated, postedAt: j.posted ? new Date(j.posted).toISOString() : null });
  }
  return { open: jobs.length, nyc, early: early.slice(0, 12) };
}

// Website reads are cached for a week (server/data is git-ignored), so a rerun only refetches
// what's new. --fresh ignores the cache.
const CACHE = path.join(root, "server", "data", "nyc-sites-cache.json");
let siteCache = {};
try {
  if (!args.has("--fresh")) siteCache = JSON.parse(fs.readFileSync(CACHE, "utf8"));
} catch {
  siteCache = {};
}
async function cachedSite(website, opts = {}) {
  const hit = siteCache[website];
  if (hit && Date.now() - hit.at < 7 * 86400e3 && hit.site.title !== undefined && (!hit.site.shallow || opts.quick)) return hit.site;
  const site = await readSite(website, opts);
  if (site?.reachable) siteCache[website] = { at: Date.now(), site };
  return site;
}

// Mail-forwarding / registered-agent addresses many startups use as their "address". They aren't
// offices, so they aren't pinned. Any address shared by 5+ startups counts too (more than a coworking space would hold).
const VIRTUAL = /^(169 MADISON AVE|228 PARK AVE S|99 WALL ST|447 BROADWAY)\b/i;

// ---------- VC and accelerator portfolios ----------

// Public portfolio pages that list each company's website. NYC funds first.
const BACKERS = [
  { name: "USV", kind: "vc", url: "https://www.usv.com/companies" },
  { name: "Lerer Hippeau", kind: "vc", url: "https://www.lererhippeau.com/portfolio" },
  { name: "BoxGroup", kind: "vc", url: "https://www.boxgroup.com/portfolio" },
  { name: "Greycroft", kind: "vc", url: "https://www.greycroft.com/portfolio" },
  { name: "RRE", kind: "vc", url: "https://www.rre.com/portfolio" },
  { name: "Flybridge", kind: "vc", url: "https://www.flybridge.com/portfolio" },
  { name: "Collaborative Fund", kind: "vc", url: "https://collaborativefund.com/portfolio/" },
  { name: "a16z", kind: "vc", url: "https://a16z.com/portfolio/" },
  { name: "Accel", kind: "vc", url: "https://www.accel.com/relationships" },
  { name: "Founders Fund", kind: "vc", url: "https://www.foundersfund.com/portfolio/" },
  { name: "Khosla", kind: "vc", url: "https://www.khoslaventures.com/portfolio" },
  { name: "Felicis", kind: "vc", url: "https://www.felicis.com/companies" },
  { name: "Kleiner Perkins", kind: "vc", url: "https://www.kleinerperkins.com/partnerships/" },
  { name: "First Round", kind: "vc", url: "https://www.firstround.com/companies" },
  { name: "GV", kind: "vc", url: "https://www.gv.com/portfolio/" },
  { name: "ERA", kind: "accelerator", url: "https://www.eranyc.com/companies/" },
  { name: "Techstars", kind: "accelerator", url: "https://www.techstars.com/portfolio" },
  { name: "Antler", kind: "accelerator", url: "https://www.antler.co/portfolio" },
];

// Links on portfolio pages that aren't portfolio companies.
const NOT_COMPANY = /(^|\.)(linkedin|twitter|x|facebook|instagram|youtube|youtu|medium|github|apple|google|goo|crunchbase|substack|tiktok|vimeo|wordpress|squarespace|webflow|wix|cloudflare|gstatic|jsdelivr|unpkg|typekit|schema|w3|hubspot|calendly|amazonaws|vercel|netlify|figma|notion|spotify|soundcloud|bit|mailchimp|sentry|intercom|segment|gravatar|wp|imgix|cloudinary|sanity|contentful|prismic|ctfassets|framerusercontent|framer|yoast|plausible|cloudfront|wikipedia|wikidata|typeform|termly|ahrefs|feedburner|chimpstatic|ogp|opengraphprotocol|gmpg|tumblr|about|bloomberg|businessinsider|wsj|nytimes|techcrunch|forbes|axios|theverge|wired|cnbc|fortune|reuters|ft|time|barrons|sfstandard|theinformation|newyorker|washingtonpost|cnn|bbc|economist|fastcompany|inc|venturebeat|podcasts|anchor|luma|lu|eventbrite|zoom|docs|drive|airtable|greenhouse|lever|ashbyhq|workable|angel|wellfound|example|apply|jobs|altareturn|fiscloudservices|newrelic|intellimize|slater|ytimg|businesswire|prnewswire|globenewswire|sec|nasdaq|nyse)\.[a-z.]+$/i;

async function portfolio(b) {
  const page = await get(b.url, { timeoutMs: 30000, maxBytes: 8_000_000 });
  if (!page) return [];
  const own = domainOf(b.url).split(".").slice(-2).join(".");
  const found = new Map();
  const add = (url, text = "") => {
    const d = domainOf(url);
    if (!d || d.endsWith(own) || NOT_COMPANY.test(d) || !/\.[a-z]{2,}$/.test(d)) return;
    const key = d.split(".").length > 2 && !/\.(co|com)\.[a-z]{2}$/.test(d) ? d : d; // keep subdomains like co.addi.com as-is
    if (!found.has(key)) found.set(key, text);
  };
  for (const l of links(page.html, page.url)) add(l.href, l.text);
  // Sites that render their grid with JavaScript keep the links in JSON.
  if (found.size < 15) for (const m of page.html.matchAll(/https?:\\?\/\\?\/((?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})/gi)) add(`https://${m[1]}`);
  console.log(`  ${b.name}: ${found.size} companies`);
  return [...found.entries()].map(([domain, text]) => ({ domain, text }));
}

/** Websites of public companies (Wikidata: listed on a stock exchange). They aren't startups. */
async function publicCompanyDomains() {
  const q = "SELECT ?w WHERE { ?c wdt:P414 ?x; wdt:P856 ?w. }";
  try {
    const res = await fetch(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(q)}`, {
      headers: { Accept: "application/sparql-results+json", "User-Agent": "TepobabyNycStartupMap/1.0 (student job app)" },
      signal: AbortSignal.timeout(120000),
    });
    const d = await res.json();
    const set = new Set(d.results.bindings.map((b) => domainOf(b.w.value)).filter(Boolean));
    console.log(`Wikidata: ${set.size} public company websites`);
    return set;
  } catch (err) {
    console.warn("Wikidata lookup failed:", err.message);
    return new Set();
  }
}

/** A readable company name from its page title / og:site_name. */
const GENERIC_NAME = /^(home|homepage|welcome|untitled|\[untitled\]|index|official site|website|log ?in|sign ?in)$/i;
function nameFrom(site, linkText, domain) {
  // The registrable label: "home.tomorrowhealth.com" -> "tomorrowhealth".
  const labels = domain.split(".");
  const core = labels.length > 2 && !/^(co|com)$/.test(labels.at(-2)) ? labels.at(-2) : labels[0];
  const label = squash(core);
  const clean = (x) =>
    String(x || "")
      .replace(/\(opens in new tab\)/gi, "")
      .replace(/https?:\/\/\S+|www\.\S+/gi, "")
      .split(/\s+[|–—·-]\s+|:\s+/)
      .map((p) => p.replace(/^[\s|,:;.-]+|[\s|,:;.-]+$/g, "").trim())
      .filter((p) => p && p.length <= 40 && !GENERIC_NAME.test(p) && !/\.[a-z]{2,}\/?$/i.test(p));
  const parts = [site.siteName, linkText, site.title].flatMap(clean);
  const match = parts.find((x) => squash(x) && (squash(x).includes(label) || label.includes(squash(x))));
  const name = match || core.replace(/^./, (c) => c.toUpperCase());
  return name.replace(/,?\s+(Inc\.?|LLC|Ltd\.?)$/i, "").trim();
}

/** Websites of companies that belong to a larger company (Wikidata: parent organization / owned by). */
async function subsidiaryDomains() {
  const q = "SELECT ?w WHERE { { ?c wdt:P749 ?p } UNION { ?c wdt:P127 ?p } ?c wdt:P856 ?w. ?c wdt:P31/wdt:P279* wd:Q4830453. }";
  try {
    const res = await fetch(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(q)}`, {
      headers: { Accept: "application/sparql-results+json", "User-Agent": "TepobabyNycStartupMap/1.0 (student job app)" },
      signal: AbortSignal.timeout(170000),
    });
    const d = await res.json();
    const set = new Set(d.results.bindings.map((b) => domainOf(b.w.value)).filter(Boolean));
    console.log(`Wikidata: ${set.size} company websites owned by another company`);
    return set;
  } catch (err) {
    console.warn("Wikidata subsidiary lookup failed:", err.message);
    return new Set();
  }
}

// Acquired or public companies that Wikidata doesn't mark yet (checked by hand).
const NOT_STARTUP_DOMAIN = new Set(["meetup.com", "kensho.com", "classpass.com", "circle.com", "amplehills.com"]);

// Investors and funds that show up on portfolio pages (co-investors, the fund's own spin-outs).
const NOT_STARTUP_NAME = /\b(global management|capital management|asset management|ventures?|venture partners|capital partners|investments?|frontier)\b/i;

// ---------- main ----------

const pick = (list, re) => list.find((x) => re.test(x)) || null;

async function main() {
  // Portfolio companies first, so YC startups can show their other backers too.
  const backed = new Map(); // domain -> { backers: Set, text }
  if (!args.has("--yc-only")) {
    console.log("Reading VC and accelerator portfolios…");
    for (const b of BACKERS) {
      for (const { domain, text } of await portfolio(b)) {
        const e = backed.get(domain) || backed.set(domain, { backers: new Set(), text }).get(domain);
        e.backers.add(b.name);
        if (!e.text && text) e.text = text;
      }
    }
    console.log(`Portfolios: ${backed.size} companies`);
  }
  const KIND = Object.fromEntries(BACKERS.map((b) => [b.name, b.kind]));
  const publicCos = args.has("--yc-only") ? new Set() : await publicCompanyDomains();
  const ownedCos = args.has("--yc-only") ? new Set() : await subsidiaryDomains();

  const all = await get(YC, { json: true, timeoutMs: 60000 });
  if (!Array.isArray(all)) throw new Error("Couldn't load the YC directory");
  const nyc = all
    .filter((c) => c.status === "Active" && /new york|brooklyn|manhattan/i.test(c.all_locations || "") && c.website)
    .slice(0, LIMIT);
  console.log(`YC directory: ${nyc.length} active startups that list New York`);

  const companies = JSON.parse(fs.readFileSync(COMPANIES, "utf8"));
  const knownBoard = new Map();
  for (const [provider, list] of Object.entries(companies)) for (const c of list) {
    if (c.domain) knownBoard.set(c.domain.toLowerCase(), { provider, slug: c.slug });
    knownBoard.set(squash(c.name), { provider, slug: c.slug });
  }

  const osm = args.has("--no-osm") ? { byDomain: new Map(), byName: new Map() } : await osmOffices();

  console.log("Reading company websites…");
  const rows = await mapLimit(nyc, 16, async (c) => {
    const site = (await cachedSite(c.website)) || { domain: domainOf(c.website), reachable: false, addresses: [], emails: [], phones: [] };
    const domain = site.domain;
    // By website, or by an exact name match for distinctive names (not "Bright" or "Level").
    const o = osm.byDomain.get(domain) || (squash(c.name).length >= 7 ? osm.byName.get(squash(c.name)) : null);
    const sources = new Set(["yc"]);

    // Office: the site's own address first, then OpenStreetMap's.
    let office = null;
    const look = lookups[domain]?.address ? lookups[domain] : null;
    for (const a of [...(site.addresses || []), o?.address, look?.address].filter(Boolean).slice(0, 5)) {
      const g = await geocode(a);
      if (g) {
        const from = site.addresses?.includes(a) ? "website" : a === look?.address && a !== o?.address ? "search" : "osm";
        office = { address: g.matched, lat: g.lat, lon: g.lon, borough: g.borough, from, ...(from === "search" ? { cite: look.source } : {}) };
        break;
      }
    }
    if (!office && o?.lat) {
      const borough = await countyAt(o.lat, o.lon);
      office = { address: o.address, lat: o.lat, lon: o.lon, borough, from: "osm" };
    }
    if (office) sources.add(office.from);

    const emails = [...(site.emails || []), o?.email].filter(Boolean);
    const careersEmail = pick(emails, CAREER_EMAIL);
    const contactEmail = careersEmail ? null : pick(emails, GENERAL_EMAIL);
    if (careersEmail || contactEmail) sources.add(site.emails?.includes(careersEmail || contactEmail) ? "website" : "osm");
    const phone = site.phones?.[0] || o?.phone || null;
    if (phone) sources.add(site.phones?.includes(phone) ? "website" : "osm");

    let board = site.board || knownBoard.get(domain) || knownBoard.get(squash(c.name)) || null;
    if (!board && c.isHiring) board = await probeBoard(c, domain);
    const roles = board ? await rolesFrom(board) : null;
    if (roles) sources.add("board");

    return {
      id: c.slug,
      name: c.name,
      domain,
      website: site.reachable ? `https://${domain}` : c.website,
      logo: c.small_logo_thumb_url && !/missing/.test(c.small_logo_thumb_url) ? c.small_logo_thumb_url : null,
      oneLiner: c.one_liner || "",
      industry: c.industry || "",
      tags: (c.tags || []).slice(0, 4),
      batch: c.batch,
      stage: c.stage || null,
      teamSize: c.team_size || null,
      ycHiring: !!c.isHiring,
      ycUrl: c.url || `https://www.ycombinator.com/companies/${c.slug}`,
      office,
      careersEmail,
      contactEmail,
      phone,
      careersUrl: site.careersUrl || (board ? boardUrl(board) : null),
      board,
      openRoles: roles?.open ?? null,
      earlyRoles: roles?.early ?? [],
      backers: ["YC", ...(backed.get(domain)?.backers ?? [])],
      sources: [...sources],
    };
  });

  // ---- VC / accelerator-backed startups not in YC's NYC list ----
  const ycDomains = new Set(rows.map((r) => r.domain));
  const ycAll = new Set(all.map((c) => domainOf(c.website)).filter(Boolean));
  const candidates = [...backed.entries()].filter(([d]) => !ycDomains.has(d) && !ycAll.has(d) && !publicCos.has(d) && !ownedCos.has(d) && !NOT_STARTUP_DOMAIN.has(d)).slice(0, LIMIT);
  console.log(`Checking ${candidates.length} VC / accelerator-backed companies for a NYC office…`);
  const skipped = { unreachable: 0, parked: 0, redirected: 0, notNyc: 0, tooUnknown: 0, notStartup: 0 };
  const vcRows = (
    await mapLimit(candidates, 24, async ([domain, { backers, text }]) => {
      const site = await cachedSite(`https://${domain}`, { quick: true });
      if (!site?.reachable) return void skipped.unreachable++;
      if (site.parked) return void skipped.parked++;
      if (site.redirected) return void skipped.redirected++;
      const o = osm.byDomain.get(domain);
      if (site.shallow && !o) return void skipped.notNyc++;
      const sources = new Set(["portfolio"]);
      let office = null;
      for (const a of [...(site.addresses || []), o?.address].filter(Boolean).slice(0, 4)) {
        const g = await geocode(a);
        if (g) {
          office = { address: g.matched, lat: g.lat, lon: g.lon, borough: g.borough, from: site.addresses?.includes(a) ? "website" : "osm" };
          break;
        }
      }
      if (!office && o?.lat) office = { address: o.address, lat: o.lat, lon: o.lon, borough: await countyAt(o.lat, o.lon), from: "osm" };
      if (office) sources.add(office.from);
      const name = nameFrom(site, text, domain);
      if (NOT_STARTUP_NAME.test(name)) return void skipped.notStartup++;
      let board = site.board || knownBoard.get(domain) || null;
      if (!board && site.mentionsNyc) board = await probeBoard({ slug: domain.split(".")[0], name }, domain);
      const roles = board ? await rolesFrom(board) : null;
      if (roles) sources.add("board");
      const inBorough = office?.borough === "Manhattan" || office?.borough === "Brooklyn";
      if (!inBorough && !(roles?.nyc > 0)) return void skipped.notNyc++;
      const list = [...backers];
      const accelOnly = list.every((b) => KIND[b] === "accelerator");
      if (accelOnly && list.length < 2 && !(roles?.open > 0)) return void skipped.tooUnknown++;
      const emails = [...(site.emails || []), o?.email].filter(Boolean);
      const careersEmail = pick(emails, CAREER_EMAIL);
      const contactEmail = careersEmail ? null : pick(emails, GENERAL_EMAIL);
      const phone = site.phones?.[0] || o?.phone || null;
      if (careersEmail || contactEmail || phone) sources.add("website");
      return {
        id: `d-${domain.replace(/[^a-z0-9]+/g, "-")}`,
        name,
        domain,
        website: `https://${domain}`,
        logo: null,
        oneLiner: (site.description || "").replace(/\s+/g, " ").slice(0, 160),
        industry: "",
        tags: [],
        batch: null,
        stage: null,
        teamSize: null,
        ycHiring: !!roles?.open,
        ycUrl: null,
        office: inBorough ? office : null,
        careersEmail,
        contactEmail,
        phone,
        careersUrl: site.careersUrl || (board ? boardUrl(board) : null),
        board,
        openRoles: roles?.open ?? null,
        nycRoles: roles?.nyc ?? 0,
        earlyRoles: roles?.early ?? [],
        backers: list,
        sources: [...sources],
      };
    })
  ).filter(Boolean);
  console.log(`VC / accelerator-backed NYC startups kept: ${vcRows.length}`, skipped);
  rows.push(...vcRows);

  fs.mkdirSync(path.dirname(CACHE), { recursive: true });
  fs.writeFileSync(CACHE, JSON.stringify(siteCache));

  const shared = new Map();
  for (const r of rows) if (r.office?.address) shared.set(r.office.address, (shared.get(r.office.address) || 0) + 1);
  for (const r of rows) {
    const a = r.office?.address;
    if (a && (VIRTUAL.test(a) || shared.get(a) >= 5)) {
      if (r.id.startsWith("d-") && !(r.nycRoles > 0)) r.drop = true; // its only NYC evidence was a mailbox
      r.mailingAddress = a;
      r.office = null;
    }
  }
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].drop) rows.splice(i, 1);
  const inMap = rows.filter((r) => r.office?.borough === "Manhattan" || r.office?.borough === "Brooklyn");
  const unplaced = rows.filter((r) => !r.office?.lat);
  const elsewhere = rows.filter((r) => r.office?.lat && !inMap.includes(r));
  const out = {
    builtAt: new Date().toISOString(),
    counts: { listed: rows.length, yc: rows.filter((r) => r.batch).length, vcBacked: rows.filter((r) => !r.batch).length, mapped: inMap.length, noAddress: unplaced.length, mailingOnly: rows.filter((r) => r.mailingAddress).length, outsideManhattanBrooklyn: elsewhere.length },
    companies: inMap,
    // Say New York but no office address was found anywhere: listed under the map, not pinned.
    unplaced: unplaced.map(({ office, ...r }) => r),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(out.counts);

  // Feed the daily job feed: add boards it doesn't have yet, marked as startups.
  if (!args.has("--no-boards")) {
    let added = 0;
    const has = new Set(Object.entries(companies).flatMap(([p, l]) => l.map((c) => `${p}:${c.slug.toLowerCase()}`)));
    for (const r of rows) {
      if (!r.board || has.has(`${r.board.provider}:${r.board.slug}`) || !r.openRoles) continue;
      const yc = nyc.find((c) => c.slug === r.id);
      const batch = String(yc?.batch || "").replace(/^(Winter|Summer|Spring|Fall) (\d{2})(\d{2})$/, (_, s, _a, y) => `${s[0]}${y}`);
      companies[r.board.provider].push({ slug: r.board.slug, name: r.name, domain: r.domain, startup: yc ? `YC ${batch}`.trim() : r.backers[0] });
      has.add(`${r.board.provider}:${r.board.slug}`);
      added++;
    }
    for (const list of Object.values(companies)) list.sort((a, b) => a.name.localeCompare(b.name));
    fs.writeFileSync(COMPANIES, JSON.stringify(companies, null, 2) + "\n");
    console.log(`Added ${added} job boards to companies.json`);
  }
}

function boardUrl({ provider, slug }) {
  return provider === "ashby" ? `https://jobs.ashbyhq.com/${slug}` : provider === "lever" ? `https://jobs.lever.co/${slug}` : `https://job-boards.greenhouse.io/${slug}`;
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
