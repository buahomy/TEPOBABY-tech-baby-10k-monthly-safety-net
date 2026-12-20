// Saved / applied jobs per signed-in student, keyed by Google account ID (`sub`).
// Each entry keeps a copy of the posting, so it stays in the list after the posting leaves the
// 7-day feed. Applied jobs are never pruned or refreshed by the daily job update: they stay until
// the student removes them, with their hiring stage (OA, phone, on-site, … offer).
// Stored with server/store.js (Upstash Redis on Vercel, a JSON file locally), one entry per student.

import * as store from "./store.js";

const MAX_JOBS = 500;
const STATUSES = new Set(["saved", "applied"]);
// Where an applied job is in the hiring process.
export const STAGES = ["applied", "oa", "phone", "onsite", "final", "team_match", "offer", "ghosted", "not_proceeding"];

// People the student reached out to about one role, and where each conversation stands.
export const CONTACT_STATUSES = ["to_reach", "dm_sent", "replied", "chat_scheduled", "chat_done", "referral_asked", "referred", "no_reply"];
const MAX_CONTACTS = 50;

const mineOf = async (sub) => (await store.get("saved-jobs", sub)) || {};
const saveMine = (sub, mine) => store.set("saved-jobs", sub, mine);

const str = (v, max) => (typeof v === "string" && v.length <= max ? v : null);

/** Validates a job's contact list. Missing → []. Throws { status: 400 } on bad input. */
export function cleanContacts(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw { status: 400, message: "Contacts must be a list." };
  if (list.length > MAX_CONTACTS) throw { status: 400, message: `Up to ${MAX_CONTACTS} people per job.` };
  return list.map((c) => {
    if (!c || typeof c !== "object") throw { status: 400, message: "Each contact must be an object." };
    const id = str(c.id, 64);
    const name = str(c.name?.trim?.(), 120);
    if (!id || !name) throw { status: 400, message: "Each contact needs a name." };
    const status = c.status ?? "to_reach";
    if (!CONTACT_STATUSES.includes(status)) throw { status: 400, message: "Unknown contact status." };
    let link = str(c.link?.trim?.() ?? "", 500) ?? "";
    if (link) {
      try {
        if (!/^https?:$/.test(new URL(link).protocol)) throw new Error();
      } catch {
        throw { status: 400, message: "Contact links must start with http:// or https://." };
      }
    }
    const now = new Date().toISOString();
    return {
      id,
      name,
      role: str(c.role, 120) ?? "",
      link,
      status,
      note: str(c.note, 1000) ?? "",
      updatedAt: str(c.updatedAt, 40) ?? now,
    };
  });
}

/** Validates and normalizes a job sent by the app. Throws { status: 400 } on bad input. */
function clean(job) {
  if (!job || typeof job !== "object") throw { status: 400, message: "Expected a job." };
  const id = str(job.id, 300);
  const company = str(job.company, 200);
  const title = str(job.title, 300);
  const url = str(job.url, 2000);
  if (!id || !company || !title || !url) throw { status: 400, message: "Job is missing id, company, title or url." };
  try {
    if (!/^https?:$/.test(new URL(url).protocol)) throw new Error();
  } catch {
    throw { status: 400, message: "Job url must be http(s)." };
  }
  const status = job.status ?? "saved";
  if (!STATUSES.has(status)) throw { status: 400, message: "Status must be saved or applied." };
  const domain = job.domain == null ? null : str(job.domain, 253);
  const stage = status === "applied" ? (job.stage ?? "applied") : null;
  if (stage !== null && !STAGES.includes(stage)) throw { status: 400, message: "Unknown application stage." };
  const now = new Date().toISOString();
  return {
    id,
    company,
    title,
    url,
    location: str(job.location, 300) ?? "",
    domain: domain && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) ? domain.toLowerCase() : null,
    postedAt: str(job.postedAt, 40) ?? null,
    source: str(job.source, 200) ?? "",
    status,
    savedAt: str(job.savedAt, 40) ?? now,
    appliedAt: status === "applied" ? (str(job.appliedAt, 40) ?? now) : null,
    stage,
    stageUpdatedAt: stage ? (str(job.stageUpdatedAt, 40) ?? now) : null,
    contacts: cleanContacts(job.contacts),
  };
}

export async function listSaved(sub) {
  return Object.values(await mineOf(sub)).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

/** Saves a job or updates its status. */
export async function upsertSaved(sub, job) {
  const mine = await mineOf(sub);
  const next = clean(job);
  const prev = mine[next.id];
  if (!prev && Object.keys(mine).length >= MAX_JOBS) throw { status: 400, message: `You can save up to ${MAX_JOBS} jobs.` };
  // Keep the original save / apply times; stamp the stage time only when the stage changes.
  mine[next.id] = {
    ...next,
    savedAt: prev?.savedAt ?? next.savedAt,
    appliedAt: next.status === "applied" ? (prev?.appliedAt ?? next.appliedAt) : null,
    stageUpdatedAt: next.stage ? (prev?.stage === next.stage ? (prev.stageUpdatedAt ?? next.stageUpdatedAt) : new Date().toISOString()) : null,
  };
  await saveMine(sub, mine);
  return mine[next.id];
}

export async function removeSaved(sub, id) {
  const mine = await mineOf(sub);
  if (mine[id]) {
    delete mine[id];
    await saveMine(sub, mine);
  }
}

/** Adds jobs saved as a guest; jobs already on the account win. */
export async function importSaved(sub, jobs) {
  if (!Array.isArray(jobs)) throw { status: 400, message: "Expected a list of jobs." };
  const mine = await mineOf(sub);
  for (const raw of jobs.slice(0, MAX_JOBS)) {
    const job = clean(raw);
    if (!mine[job.id] && Object.keys(mine).length < MAX_JOBS) mine[job.id] = job;
  }
  await saveMine(sub, mine);
  return listSaved(sub);
}
