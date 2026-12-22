import { useEffect, useMemo, useRef, useState } from "react";
import maplibregl, { GeoJSONSource, Map as MlMap, Marker } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import "./nycStartupMap.css";
import RolePeople from "./RolePeople";
import { SavedJob, SavedJobsApi } from "../utils/savedJobs";
import { timeAgo } from "../utils/postings";

// NYC startup map (Home → Startups): every startup we could place in Manhattan or Brooklyn, so the
// student can work through them one by one for new grad roles. Hover (or tap) a logo for its office,
// careers email, phone, stage and its entry-level / new grad roles; "Track outreach" saves the
// startup to My Jobs and opens People for it, and the pin turns green once someone is contacted.

type Role = { title: string; url: string; location: string; level: "entry" | "internship"; labeled: boolean; postedAt: string | null; live?: boolean };
export type Startup = {
  id: string;
  name: string;
  domain: string | null;
  website: string;
  logo: string | null;
  oneLiner: string;
  industry: string;
  tags: string[];
  batch: string | null; // YC batch; null for VC / accelerator-backed startups outside YC
  stage: "Early" | "Growth" | null;
  teamSize: number | null;
  ycHiring: boolean;
  ycUrl: string | null;
  backers?: string[]; // "YC", "USV", "a16z", "ERA"…
  nycRoles?: number;
  office?: { address: string | null; lat: number; lon: number; borough: "Manhattan" | "Brooklyn"; from: "website" | "osm" | "search"; cite?: string } | null;
  mailingAddress?: string;
  careersEmail: string | null;
  contactEmail: string | null;
  phone: string | null;
  careersUrl: string | null;
  openRoles: number | null;
  earlyRoles: Role[];
  sources: string[];
};
type Data = { builtAt: string | null; counts: Record<string, number>; companies: Startup[]; unplaced: Startup[] };

type Filter = "all" | "roles" | "email" | "phone" | "todo";
const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "roles", label: "🎓 Entry-level roles open" },
  { id: "email", label: "✉️ Careers email" },
  { id: "phone", label: "📞 Phone" },
  { id: "todo", label: "Not reached yet" },
];
type Borough = "all" | "Manhattan" | "Brooklyn";

const STYLE = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";
// Lower Manhattan, Midtown and north Brooklyn, where most of the startups are.
const BOUNDS: [[number, number], [number, number]] = [
  [-74.03, 40.67],
  [-73.93, 40.79],
];
const SOURCE_LABEL: Record<string, string> = { yc: "YC directory", portfolio: "investor portfolio", website: "company website", osm: "OpenStreetMap", board: "job board", search: "web search" };

export const outreachId = (s: Startup) => `nyc:${s.id}`;
const shortBatch = (b: string | null = "") => (b || "").replace(/^(Winter|Summer|Spring|Fall) (\d{2})(\d{2})$/, (_, s: string, _a, y: string) => `${s[0]}${y}`);
const roleCount = (s: Startup) => s.earlyRoles.length;

function logoEl(s: Startup, className: string) {
  const el = document.createElement("span");
  el.className = className;
  const fallback = () => {
    el.textContent = s.name[0];
    el.classList.add("is-letter");
  };
  const srcs = [s.logo, s.domain ? `/api/logo/${s.domain}` : null].filter(Boolean) as string[];
  if (!srcs.length) fallback();
  else {
    const img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    let i = 0;
    img.src = srcs[0];
    img.onerror = () => (++i < srcs.length ? (img.src = srcs[i]) : (img.remove(), fallback()));
    el.appendChild(img);
  }
  return el;
}

function Logo({ s }: { s: Startup }) {
  const [step, setStep] = useState(0);
  const srcs = [s.logo, s.domain ? `/api/logo/${s.domain}` : null].filter(Boolean) as string[];
  return (
    <span className="nm-logo" aria-hidden="true">
      {step < srcs.length ? <img src={srcs[step]} alt="" onError={() => setStep(step + 1)} /> : s.name[0]}
    </span>
  );
}

type Props = { saved: SavedJobsApi };

export default function NycStartupMap({ saved }: Props) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [borough, setBorough] = useState<Borough>("all");
  const [query, setQuery] = useState("");
  const [backer, setBacker] = useState("all");
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [peopleFor, setPeopleFor] = useState<string | null>(null);
  const [showUnplaced, setShowUnplaced] = useState(false);
  const [listShown, setListShown] = useState(20);
  const mapEl = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const markers = useRef(new Map<string, Marker>());
  const hideTimer = useRef<number>();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    fetch("/api/startups/nyc")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(setData)
      .catch(() => setError("Couldn't load the startup map. Try again in a moment."));
  }, []);

  // Outreach state from My Jobs: a startup is "reached" once someone is on its People list.
  const outreach = useMemo(() => new Map(saved.jobs.filter((j) => j.id.startsWith("nyc:")).map((j) => [j.id, j])), [saved.jobs]);
  const reached = (s: Startup) => (outreach.get(outreachId(s))?.contacts?.length ?? 0) > 0;

  const visible = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    return data.companies.filter((s) => {
      if (borough !== "all" && s.office?.borough !== borough) return false;
      if (backer !== "all" && !(s.backers ?? ["YC"]).includes(backer)) return false;
      if (filter === "roles" && !roleCount(s)) return false;
      if (filter === "email" && !s.careersEmail) return false;
      if (filter === "phone" && !s.phone) return false;
      if (filter === "todo" && reached(s)) return false;
      if (q && !`${s.name} ${s.oneLiner} ${s.industry} ${s.tags.join(" ")} ${(s.backers ?? []).join(" ")}`.toLowerCase().includes(q)) return false;
      return true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, filter, borough, backer, query, outreach]);

  // Backers with a count, most common first, for the "Backed by" picker.
  const backerOptions = useMemo(() => {
    const n = new Map<string, number>();
    for (const s of data?.companies ?? []) for (const b of s.backers ?? ["YC"]) n.set(b, (n.get(b) || 0) + 1);
    return [...n.entries()].sort((a, b) => b[1] - a[1]);
  }, [data]);

  const byId = useMemo(() => new Map((data?.companies ?? []).concat(data?.unplaced ?? []).map((s) => [s.id, s])), [data]);
  const active = byId.get(pinnedId || hoverId || "") || null;

  // ---- the map ----
  useEffect(() => {
    if (!data || !mapEl.current || map.current) return;
    const coarse = window.matchMedia("(pointer: coarse)").matches;
    const m = new maplibregl.Map({
      container: mapEl.current,
      style: STYLE,
      bounds: BOUNDS,
      fitBoundsOptions: { padding: 10 },
      maxBounds: [
        [-74.35, 40.45],
        [-73.6, 41.0],
      ],
      attributionControl: { compact: true },
      cooperativeGestures: coarse,
      dragRotate: false,
      pitchWithRotate: false,
    });
    m.touchZoomRotate.disableRotation();
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
    map.current = m;
    m.on("load", () => {
      m.addSource("startups", { type: "geojson", data: { type: "FeatureCollection", features: [] }, cluster: true, clusterRadius: 30, clusterMaxZoom: 15 });
      m.addLayer({
        id: "clusters",
        type: "circle",
        source: "startups",
        filter: ["has", "point_count"],
        paint: {
          "circle-color": "#6366f1",
          "circle-opacity": 0.92,
          "circle-stroke-color": "rgba(255,255,255,0.85)",
          "circle-stroke-width": 1.5,
          "circle-radius": ["step", ["get", "point_count"], 14, 10, 18, 40, 23, 100, 28],
        },
      });
      m.addLayer({
        id: "cluster-count",
        type: "symbol",
        source: "startups",
        filter: ["has", "point_count"],
        layout: { "text-field": ["get", "point_count_abbreviated"], "text-size": 12, "text-font": ["Open Sans Bold", "Arial Unicode MS Bold"] },
        paint: { "text-color": "#ffffff" },
      });
      m.on("click", "clusters", async (e) => {
        const f = e.features?.[0];
        if (!f) return;
        const src = m.getSource("startups") as GeoJSONSource;
        const zoom = await src.getClusterExpansionZoom(f.properties.cluster_id);
        m.easeTo({ center: (f.geometry as GeoJSON.Point).coordinates as [number, number], zoom: zoom + 0.2 });
      });
      m.on("mouseenter", "clusters", () => (m.getCanvas().style.cursor = "pointer"));
      m.on("mouseleave", "clusters", () => (m.getCanvas().style.cursor = ""));
      m.on("click", (e) => {
        if (!m.queryRenderedFeatures(e.point, { layers: ["clusters"] }).length) setPinnedId(null);
      });
      setReady(true);
    });
    return () => {
      m.remove();
      map.current = null;
      markers.current.clear();
    };
  }, [data]);

  // Data → source.
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    const src = m.getSource("startups") as GeoJSONSource | undefined;
    src?.setData({
      type: "FeatureCollection",
      features: visible.map((s) => ({ type: "Feature", properties: { id: s.id }, geometry: { type: "Point", coordinates: [s.office!.lon, s.office!.lat] } })),
    });
  }, [visible, ready]);

  // Logo markers for the points that aren't in a cluster.
  useEffect(() => {
    const m = map.current;
    if (!ready || !m) return;
    const sync = () => {
      const want = new Set<string>();
      for (const f of m.querySourceFeatures("startups")) {
        if (f.properties?.cluster) continue;
        const id = String(f.properties?.id);
        if (want.has(id)) continue;
        want.add(id);
        if (markers.current.has(id)) continue;
        const s = byId.get(id);
        if (!s?.office) continue;
        const el = document.createElement("button");
        el.type = "button";
        el.className = "nm-pin";
        el.setAttribute("aria-label", s.name);
        el.dataset.id = id;
        el.appendChild(logoEl(s, "nm-pin-logo"));
        el.addEventListener("mouseenter", () => {
          window.clearTimeout(hideTimer.current);
          setHoverId(id);
        });
        el.addEventListener("mouseleave", () => {
          hideTimer.current = window.setTimeout(() => setHoverId((h) => (h === id ? null : h)), 250);
        });
        el.addEventListener("click", (ev) => {
          ev.stopPropagation();
          setPinnedId((p) => (p === id ? null : id));
        });
        markers.current.set(id, new maplibregl.Marker({ element: el }).setLngLat([s.office.lon, s.office.lat]).addTo(m));
      }
      for (const [id, mk] of markers.current) if (!want.has(id)) (mk.remove(), markers.current.delete(id));
    };
    m.on("render", sync);
    sync();
    return () => {
      m.off("render", sync);
    };
  }, [ready, byId]);

  // Pin states: selected, reached, has roles.
  useEffect(() => {
    for (const [id, mk] of markers.current) {
      const s = byId.get(id);
      const el = mk.getElement();
      el.classList.toggle("is-active", id === (pinnedId || hoverId));
      el.classList.toggle("is-reached", !!s && reached(s));
      el.classList.toggle("has-roles", !!s && roleCount(s) > 0);
    }
  });

  const flyTo = (s: Startup) => {
    setPinnedId(s.id);
    if (s.office && map.current) {
      map.current.flyTo({ center: [s.office.lon, s.office.lat], zoom: Math.max(map.current.getZoom(), 16), speed: 1.6 });
      mapEl.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };

  // ---- outreach (People) ----
  const trackOutreach = (s: Startup) => {
    const id = outreachId(s);
    if (!outreach.has(id)) {
      const job: SavedJob = {
        id,
        company: s.name,
        title: "New grad outreach",
        url: s.careersUrl || s.website,
        location: s.office ? `${s.office.borough}, NY` : "New York, NY",
        domain: s.domain,
        postedAt: null,
        source: "NYC startup map",
        status: "saved",
        savedAt: new Date().toISOString(),
        appliedAt: null,
        contacts: [],
      };
      saved.add(job);
    }
    setPeopleFor(id);
  };
  const peopleJob = peopleFor ? saved.jobs.find((j) => j.id === peopleFor) : undefined;

  if (error) return <p className="empty">{error}</p>;
  if (!data) return <div className="nm-map nm-map--loading" aria-busy="true" aria-label="Loading the startup map" />;

  const withRoles = data.companies.filter((s) => roleCount(s) > 0).length;
  const reachedCount = data.companies.concat(data.unplaced).filter(reached).length;
  const total = data.companies.length + data.unplaced.length;

  return (
    <div className="nm">
      <div className="nm-stats" aria-label="Progress">
        <span>
          <b>{data.companies.length}</b> on the map
        </span>
        <span>
          <b>{withRoles}</b> with entry-level roles
        </span>
        <span className={reachedCount ? "is-good" : ""}>
          <b>
            {reachedCount}/{total}
          </b>{" "}
          reached
        </span>
      </div>

      <div className="nm-controls">
        <input className="nm-search" type="search" placeholder="Search startups, e.g. fintech, AI, health" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search startups" />
        <div className="nm-borough" role="group" aria-label="Borough">
          {(["all", "Manhattan", "Brooklyn"] as Borough[]).map((b) => (
            <button key={b} type="button" className={borough === b ? "is-on" : ""} aria-pressed={borough === b} onClick={() => setBorough(b)}>
              {b === "all" ? "Both" : b}
            </button>
          ))}
        </div>
      </div>
      <select className="nm-backer" value={backer} onChange={(e) => setBacker(e.target.value)} aria-label="Backed by">
        <option value="all">Backed by: any investor</option>
        {backerOptions.map(([b, n]) => (
          <option key={b} value={b}>
            {b} ({n})
          </option>
        ))}
      </select>
      <div className="role-tracks nm-filters" role="group" aria-label="Show">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" className={filter === f.id ? "is-on" : ""} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
            {f.label}
          </button>
        ))}
      </div>

      <div className="nm-map-wrap">
        <div ref={mapEl} className="nm-map" data-testid="nyc-map" />
        <div className="nm-legend" aria-hidden="true">
          <span>
            <i className="nm-dot nm-dot--roles" /> entry-level roles
          </span>
          <span>
            <i className="nm-dot nm-dot--reached" /> reached
          </span>
        </div>
        {active && (
          <StartupCard
            s={active}
            pinned={pinnedId === active.id}
            reached={reached(active)}
            people={outreach.get(outreachId(active))?.contacts?.length ?? 0}
            onEnter={() => window.clearTimeout(hideTimer.current)}
            onLeave={() => !pinnedId && (hideTimer.current = window.setTimeout(() => setHoverId(null), 250))}
            onClose={() => (setPinnedId(null), setHoverId(null))}
            onOutreach={() => trackOutreach(active)}
          />
        )}
      </div>
      <p className="nm-hint">{window.matchMedia?.("(pointer: coarse)").matches ? "Tap a logo for details. Two fingers to move the map." : "Hover a logo for details; click to keep it open."}</p>

      <ul className="nm-list" aria-label="Startups">
        {visible.slice(0, listShown).map((s) => (
          <li key={s.id}>
            <button type="button" className={`nm-row${reached(s) ? " is-reached" : ""}`} onClick={() => flyTo(s)}>
              <Logo s={s} />
              <span className="nm-row-copy">
                <span className="nm-row-name">
                  {s.name}
                  {reached(s) && <span className="nm-tag nm-tag--reached">✓ reached</span>}
                </span>
                <span className="nm-row-detail">
                  {s.office?.borough} · {label(s)} · {s.oneLiner}
                </span>
              </span>
              {roleCount(s) > 0 && <span className="nm-tag nm-tag--roles">{roleCount(s)} 🎓</span>}
            </button>
          </li>
        ))}
      </ul>
      {visible.length > listShown && (
        <button type="button" className="nm-more" onClick={() => setListShown(listShown + 30)}>
          Show more ({visible.length - listShown} left)
        </button>
      )}
      {!visible.length && <p className="empty">No startups match. Try another filter.</p>}

      {data.unplaced.length > 0 && (
        <div className="nm-unplaced">
          <button type="button" className="nm-unplaced-toggle" aria-expanded={showUnplaced} onClick={() => setShowUnplaced(!showUnplaced)}>
            {showUnplaced ? "▾" : "▸"} {data.unplaced.length} more NYC startups with no office address found
          </button>
          {showUnplaced && (
            <>
              <p className="nm-note">
                These list New York in YC's directory, or are VC-backed with NYC roles on their job board, but no office address
                was found (website, OpenStreetMap or web search), so they can't be pinned or confirmed as Manhattan /
                Brooklyn. Still worth reaching out to.
              </p>
              <ul className="nm-list">
                {data.unplaced
                  .slice()
                  .sort((a, b) => roleCount(b) - roleCount(a) || a.name.localeCompare(b.name))
                  .map((s) => (
                    <li key={s.id}>
                      <button type="button" className={`nm-row${reached(s) ? " is-reached" : ""}`} onClick={() => setPinnedId(s.id)}>
                        <Logo s={s} />
                        <span className="nm-row-copy">
                          <span className="nm-row-name">
                            {s.name}
                            {reached(s) && <span className="nm-tag nm-tag--reached">✓ reached</span>}
                          </span>
                          <span className="nm-row-detail">
                            {label(s)} · {s.oneLiner}
                          </span>
                        </span>
                        {roleCount(s) > 0 && <span className="nm-tag nm-tag--roles">{roleCount(s)} 🎓</span>}
                      </button>
                    </li>
                  ))}
              </ul>
            </>
          )}
        </div>
      )}

      <p className="block-foot">
        Startups from YC's directory that list New York, plus NYC startups in the public portfolios of well-known VCs and
        accelerators (USV, Lerer Hippeau, BoxGroup, Greycroft, RRE, a16z, Accel, First Round, ERA, Techstars and more), minus
        public companies, dead or acquired sites and accelerator-only startups that aren't hiring. Offices come from each
        company's website, OpenStreetMap or a cited web search, checked with the US Census geocoder; only Manhattan and
        Brooklyn are mapped. Emails and phones are shown only where the
        company publishes them. Roles refresh with the daily job feed.{data.builtAt ? ` Directory built ${timeAgo(data.builtAt)}.` : ""}
      </p>

      {peopleJob && <RolePeople job={peopleJob} onChange={(contacts) => saved.setContacts(peopleJob.id, contacts)} onClose={() => setPeopleFor(null)} />}
    </div>
  );
}

type CardProps = {
  s: Startup;
  pinned: boolean;
  reached: boolean;
  people: number;
  onEnter: () => void;
  onLeave: () => void;
  onClose: () => void;
  onOutreach: () => void;
};

function StartupCard({ s, pinned, reached, people, onEnter, onLeave, onClose, onOutreach }: CardProps) {
  const newGrad = s.earlyRoles.filter((r) => r.level === "entry");
  const interns = s.earlyRoles.filter((r) => r.level === "internship");
  const mapsUrl = s.office?.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${s.name}, ${s.office.address}`)}` : null;
  return (
    <div className={`nm-card${pinned ? " is-pinned" : ""}`} role="dialog" aria-label={s.name} onMouseEnter={onEnter} onMouseLeave={onLeave}>
      <div className="nm-card-head">
        <Logo s={s} />
        <div className="nm-card-title">
          <a href={s.website} target="_blank" rel="noreferrer" className="nm-card-name">
            {s.name} ↗
          </a>
          <span className="nm-card-sub">{s.oneLiner}</span>
        </div>
        <button type="button" className="nm-card-x" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </div>

      <div className="nm-facts">
        {s.batch && (
          <span className="nm-fact" title="Funding stage from YC's directory">
            🚀 YC {shortBatch(s.batch)}
            {s.stage ? ` · ${s.stage} stage` : ""}
          </span>
        )}
        {otherBackers(s).length > 0 && <span className="nm-fact nm-fact--backers">💰 Backed by {otherBackers(s).join(", ")}</span>}
        {s.teamSize ? <span className="nm-fact">👥 {s.teamSize} people</span> : null}
        {s.industry && <span className="nm-fact">{s.industry}</span>}
      </div>

      <dl className="nm-dl">
        <dt>Office</dt>
        <dd>
          {s.office?.address ? (
            <>
              <a href={mapsUrl!} target="_blank" rel="noreferrer">
                {titleCase(s.office.address)}
              </a>
              {s.office.from === "search" && s.office.cite && (
                <>
                  {" "}
                  <a className="nm-cite" href={s.office.cite} target="_blank" rel="noreferrer" title="Found by web search, not on the company's own site">
                    (web search source ↗)
                  </a>
                </>
              )}
            </>
          ) : s.office ? (
            `${s.office.borough} (pinned from OpenStreetMap)`
          ) : s.mailingAddress ? (
            <>
              <span className="nm-muted">Mailing address only:</span> {titleCase(s.mailingAddress)}{" "}
              <span className="nm-muted">(a mail-forwarding address, not an office)</span>
            </>
          ) : (
            <span className="nm-muted">Not found</span>
          )}
        </dd>
        <dt>Careers email</dt>
        <dd>
          {s.careersEmail ? (
            <a href={`mailto:${s.careersEmail}`}>{s.careersEmail}</a>
          ) : s.contactEmail ? (
            <>
              <a href={`mailto:${s.contactEmail}`}>{s.contactEmail}</a> <span className="nm-muted">(general inbox)</span>
            </>
          ) : (
            <span className="nm-muted">Not published</span>
          )}
        </dd>
        <dt>Phone</dt>
        <dd>{s.phone ? <a href={`tel:${s.phone.replace(/[^\d+]/g, "")}`}>{s.phone}</a> : <span className="nm-muted">Not published</span>}</dd>
        <dt>Careers</dt>
        <dd>
          {s.careersUrl ? (
            <a href={s.careersUrl} target="_blank" rel="noreferrer">
              Careers page ↗
            </a>
          ) : (
            <span className="nm-muted">No careers page found</span>
          )}
          {s.ycUrl && (
            <>
              {" · "}
              <a href={s.ycUrl} target="_blank" rel="noreferrer">
                YC profile ↗
              </a>
            </>
          )}
        </dd>
      </dl>

      <div className="nm-roles">
        <div className="nm-roles-head">
          Entry-level &amp; new grad
          {s.openRoles != null && <span className="nm-muted"> · {s.openRoles} open roles in all</span>}
        </div>
        {newGrad.length + interns.length === 0 ? (
          <p className="nm-muted nm-roles-none">
            {s.ycHiring ? "Hiring, but nothing entry-level open right now. Reach out anyway; small teams hire off-cycle." : "No entry-level roles open right now."}
          </p>
        ) : (
          <ul>
            {[...newGrad, ...interns].slice(0, pinned ? 8 : 3).map((r) => (
              <li key={r.url}>
                <a href={r.url} target="_blank" rel="noreferrer">
                  {r.title}
                </a>
                <span className="nm-role-meta">
                  {r.level === "internship" ? "Intern" : r.labeled ? "New grad" : "Level not stated"}
                  {r.location ? ` · ${r.location}` : ""}
                </span>
              </li>
            ))}
            {!pinned && newGrad.length + interns.length > 3 && <li className="nm-muted">Click the logo for all {newGrad.length + interns.length}…</li>}
          </ul>
        )}
      </div>

      <div className="nm-card-actions">
        <button type="button" className={`nm-outreach${reached ? " is-reached" : ""}`} onClick={onOutreach}>
          {reached ? `👥 People · ${people}` : "👥 Track outreach"}
        </button>
        <span className="nm-src">From {s.sources.map((k) => SOURCE_LABEL[k] || k).join(", ")}</span>
      </div>
    </div>
  );
}

const otherBackers = (s: Startup) => (s.backers ?? []).filter((b) => b !== "YC");
const label = (s: Startup) => (s.batch ? shortBatch(s.batch) : otherBackers(s).slice(0, 2).join(", "));

const titleCase = (a: string) =>
  a
    .toLowerCase()
    .replace(/\b([a-z])/g, (c) => c.toUpperCase())
    .replace(/\b(Ny)\b/g, "NY")
    .replace(/\b(\d+)(St|Nd|Rd|Th)\b/g, (_, n, s) => n + s.toLowerCase())
    .replace(/, (\d{5})$/, " $1");
