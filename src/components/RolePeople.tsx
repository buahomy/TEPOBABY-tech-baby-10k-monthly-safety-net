import { FormEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { searchUrl } from "../utils/linkedin";
import { timeAgo } from "../utils/postings";
import { CONTACT_STATUSES, Contact, ContactStatus, SavedJob } from "../utils/savedJobs";
import "./rolePeople.css";

// Side panel for one saved job: the people you DM'd or plan to DM about that role (recruiters,
// alumni, engineers on the team) and where each conversation stands, from "DM sent" to "Referred".
// Saved with the job, so it syncs to the account like the job itself.

type Props = {
  job: SavedJob;
  onChange: (contacts: Contact[]) => void;
  onClose: () => void;
};

const blank = { name: "", role: "", link: "", status: "dm_sent" as ContactStatus, note: "" };
type Draft = typeof blank;

const newId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `c${Date.now()}${Math.random().toString(36).slice(2, 8)}`;

/** Accept "linkedin.com/in/…" without a scheme. */
function normalizeLink(raw: string): string {
  const v = raw.trim();
  if (!v) return "";
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
}

export default function RolePeople({ job, onChange, onClose }: Props) {
  const contacts = job.contacts ?? [];
  const [editing, setEditing] = useState<string | "new" | null>(contacts.length ? null : "new");
  const [draft, setDraft] = useState<Draft>(blank);
  const [error, setError] = useState("");
  const body = useRef<HTMLDivElement>(null);

  // Opening or closing the form starts the panel at the top.
  useEffect(() => {
    body.current?.scrollTo({ top: 0 });
  }, [editing]);

  // Esc closes the panel (or the open form first).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (editing) setEditing(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, onClose]);

  const startAdd = () => {
    setDraft(blank);
    setError("");
    setEditing("new");
  };
  const startEdit = (c: Contact) => {
    setDraft({ name: c.name, role: c.role, link: c.link, status: c.status, note: c.note });
    setError("");
    setEditing(c.id);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const name = draft.name.trim();
    if (!name) return setError("Add a name.");
    const link = normalizeLink(draft.link);
    if (link) {
      try {
        new URL(link);
      } catch {
        return setError("That link doesn't look right.");
      }
    }
    const now = new Date().toISOString();
    const entry: Contact = { id: editing === "new" || !editing ? newId() : editing, name, role: draft.role.trim(), link, status: draft.status, note: draft.note.trim(), updatedAt: now };
    onChange(editing === "new" ? [entry, ...contacts] : contacts.map((c) => (c.id === editing ? { ...entry, updatedAt: c.status === entry.status && c.note === entry.note ? c.updatedAt : now } : c)));
    setEditing(null);
  };

  const setStatus = (id: string, status: ContactStatus) =>
    onChange(contacts.map((c) => (c.id === id ? { ...c, status, updatedAt: new Date().toISOString() } : c)));
  const remove = (id: string) => onChange(contacts.filter((c) => c.id !== id));

  const counts = CONTACT_STATUSES.map((s) => ({ ...s, n: contacts.filter((c) => c.status === s.id).length })).filter((s) => s.n);

  const panel = (
    <div className="rp-backdrop" onClick={onClose}>
      <aside className="rp" role="dialog" aria-modal="true" aria-label={`People for ${job.title} at ${job.company}`} onClick={(e) => e.stopPropagation()}>
        <header className="rp-head">
          <div className="rp-head-text">
            <p className="rp-kicker">People for this role</p>
            <h2 className="rp-title">{job.company}</h2>
            <p className="rp-sub">{job.title}</p>
          </div>
          <button type="button" className="rp-icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>

        {counts.length > 0 && (
          <div className="rp-counts" aria-label="Where your conversations stand">
            {counts.map((s) => (
              <span key={s.id} className={`rp-chip rp--${s.id}`}>
                {s.label} · {s.n}
              </span>
            ))}
          </div>
        )}

        <div className="rp-body" ref={body}>
          {editing ? (
            <form className="rp-form" onSubmit={submit}>
              <p className="rp-form-title">{editing === "new" ? "Add a person" : "Edit person"}</p>
              <label className="rp-field">
                <span>Name *</span>
                <input autoFocus value={draft.name} maxLength={120} placeholder="e.g. Jordan Lee" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </label>
              <label className="rp-field">
                <span>Who they are</span>
                <input value={draft.role} maxLength={120} placeholder="Recruiter, alum, engineer on the team…" onChange={(e) => setDraft({ ...draft, role: e.target.value })} />
              </label>
              <label className="rp-field">
                <span>LinkedIn or other link</span>
                <input value={draft.link} maxLength={500} inputMode="url" placeholder="linkedin.com/in/…" onChange={(e) => setDraft({ ...draft, link: e.target.value })} />
              </label>
              <div className="rp-field">
                <span>Status</span>
                <div className="rp-status-pick" role="radiogroup" aria-label="Status">
                  {CONTACT_STATUSES.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      role="radio"
                      aria-checked={draft.status === s.id}
                      className={`rp-chip rp--${s.id}${draft.status === s.id ? " is-current" : ""}`}
                      onClick={() => setDraft({ ...draft, status: s.id })}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>
              <label className="rp-field">
                <span>Notes</span>
                <textarea rows={3} value={draft.note} maxLength={1000} placeholder="What you sent, chat time, what they said…" onChange={(e) => setDraft({ ...draft, note: e.target.value })} />
              </label>
              {error && <p className="rp-error">{error}</p>}
              <div className="rp-form-actions">
                {contacts.length > 0 && (
                  <button type="button" className="rp-btn rp-btn--ghost" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                )}
                <button type="submit" className="rp-btn">
                  {editing === "new" ? "Add person" : "Save"}
                </button>
              </div>
            </form>
          ) : (
            <>
              <div className="rp-toolbar">
                <button type="button" className="rp-btn" onClick={startAdd}>
                  ＋ Add person
                </button>
                <a className="rp-link" href={searchUrl(`${job.company} recruiter`)} target="_blank" rel="noreferrer">
                  Find on LinkedIn ↗
                </a>
              </div>
              <ul className="rp-list">
                {contacts.map((c) => (
                  <li key={c.id} className="rp-person">
                    <div className="rp-person-top">
                      <span className="rp-avatar" aria-hidden="true">
                        {c.name
                          .split(/\s+/)
                          .slice(0, 2)
                          .map((w) => w[0]?.toUpperCase())
                          .join("")}
                      </span>
                      <span className="rp-person-text">
                        {c.link ? (
                          <a href={c.link} target="_blank" rel="noreferrer" className="rp-name">
                            {c.name} ↗
                          </a>
                        ) : (
                          <span className="rp-name">{c.name}</span>
                        )}
                        {c.role && <span className="rp-role">{c.role}</span>}
                      </span>
                      <button type="button" className="rp-icon-btn rp-icon-btn--sm" onClick={() => startEdit(c)} aria-label={`Edit ${c.name}`}>
                        ✎
                      </button>
                    </div>
                    <label className="rp-status">
                      <span className="rp-sr">Status for {c.name}</span>
                      <select className={`rp-select rp--${c.status}`} value={c.status} onChange={(e) => setStatus(c.id, e.target.value as ContactStatus)}>
                        {CONTACT_STATUSES.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                      <span className="rp-when">updated {timeAgo(c.updatedAt)}</span>
                    </label>
                    {c.note && <p className="rp-note">{c.note}</p>}
                    <button type="button" className="rp-remove" onClick={() => remove(c.id)}>
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
              {!contacts.length && <p className="rp-empty">No one yet. Add the recruiters, alumni and engineers you message about this role.</p>}
            </>
          )}
        </div>
      </aside>
    </div>
  );

  // Render over the whole app screen, not inside the scrolling tab.
  const host = (typeof document !== "undefined" && document.querySelector(".m01 .main")) || document.body;
  return createPortal(panel, host);
}

/** Small button that opens the panel, showing how many people you've added. */
export function PeopleButton({ job, onOpen }: { job: SavedJob; onOpen: () => void }) {
  const n = job.contacts?.length ?? 0;
  const hot = job.contacts?.filter((c) => c.status === "chat_scheduled").length ?? 0;
  return (
    <button type="button" className={`people-btn${n ? " has-people" : ""}`} onClick={onOpen} aria-label={`People for ${job.title} at ${job.company}: ${n}`}>
      👥 People{n ? ` · ${n}` : ""}
      {hot > 0 && <span className="people-hot">☕ {hot}</span>}
    </button>
  );
}
