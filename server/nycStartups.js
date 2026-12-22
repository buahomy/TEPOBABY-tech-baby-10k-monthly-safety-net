// NYC startup map (Home → Startups): the startups with an office in Manhattan or Brooklyn, built by
// `npm run nyc-startups` into server/jobs/nycStartups.json, plus their entry-level and new grad
// roles from today's job feed (their boards are in companies.json, so the daily update reads them).

import fs from "node:fs";
import { allPostings } from "./jobs/index.js";
import { isRemoteOrNyc, isUSLocation } from "./jobs/classify.js";

const FILE = new URL("./jobs/nycStartups.json", import.meta.url);
let data = null;
function load() {
  if (!data) {
    try {
      data = JSON.parse(fs.readFileSync(FILE, "utf8"));
    } catch {
      data = { builtAt: null, counts: {}, companies: [], unplaced: [] };
    }
  }
  return data;
}

const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

export function nycDomains() {
  const d = load();
  return new Set([...d.companies, ...d.unplaced].map((c) => c.domain).filter(Boolean));
}

/** The map's data, with each startup's early-career roles from the live feed merged in. */
export function nycStartups() {
  const d = load();
  const byDomain = new Map();
  const byName = new Map();
  for (const p of allPostings()) {
    if (p.level !== "entry" && p.level !== "internship") continue;
    if (!isRemoteOrNyc(p.location) && !isUSLocation(p.location)) continue;
    const role = { title: p.title, url: p.url, location: p.location, level: p.level, labeled: !p.levelGuess, postedAt: p.postedAt, live: true };
    if (p.domain) (byDomain.get(p.domain) || byDomain.set(p.domain, []).get(p.domain)).push(role);
    (byName.get(squash(p.company)) || byName.set(squash(p.company), []).get(squash(p.company))).push(role);
  }
  const withRoles = (c) => {
    const live = byDomain.get(c.domain) || byName.get(squash(c.name)) || [];
    const seen = new Set();
    const roles = [...live, ...(c.earlyRoles || [])].filter((r) => r.url && !seen.has(r.url) && seen.add(r.url));
    // NYC roles first, then new grad before internships, then newest.
    roles.sort((a, b) => Number(isNyc(b.location)) - Number(isNyc(a.location)) || (a.level === b.level ? 0 : a.level === "entry" ? -1 : 1) || String(b.postedAt || "").localeCompare(String(a.postedAt || "")));
    return { ...c, earlyRoles: roles.slice(0, 15) };
  };
  return { builtAt: d.builtAt, counts: d.counts, companies: d.companies.map(withRoles), unplaced: d.unplaced.map(withRoles) };
}

const isNyc = (loc = "") => /new york|nyc|brooklyn|manhattan/i.test(loc);
