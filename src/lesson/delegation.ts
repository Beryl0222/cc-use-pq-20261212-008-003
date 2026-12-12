import type { Capture, Original, Session, SignedItem } from "../observations/schema.js";
import { code, count } from "../observations/schema.js";
import { dedup, type Collection } from "../observations/archive.js";

export type OriginStanding = "home" | "delegated" | "unattested";

export interface DelegationWindow {
  id: string;
  origin: string;
  from: number;
  to: number;
  evidence: Original[];
}

export interface ContestedDelegation {
  id: string;
  origin: string;
  variants: { from: number; to: number; evidence: Original[] }[];
}

export interface OriginAttribution {
  origin: string;
  standing: OriginStanding;
  covering: string[];
  ordinal: number[];
  witness: Original[];
}

export interface CaptureAttribution {
  id: string;
  category: "home" | "delegated" | "unattested";
  home: string[];
  trusted: Original[];
  quarantined: Original[];
  delegations: DelegationWindow[];
  contested: ContestedDelegation[];
  origins: OriginAttribution[];
}

export interface ParallelMaterial {
  id: string;
  session: string;
  origins: string[];
  reason: "parallel-session same-number record" | "no delegation covers this station window";
  evidence: Original[];
}

export interface QuarantineLine extends ParallelMaterial {
  record: SignedItem["record"];
}

const sortedOrigins = (values: Iterable<string>) =>
  Array.from(new Set(values)).sort((a, b) => a.localeCompare(b, "en"));
const dedupCompare = (a: Original, b: Original) =>
  a.origin.localeCompare(b.origin, "en") || a.ordinal - b.ordinal;

/**
 * Stations that belong to the classroom itself: any station carrying the
 * session record, one of its seat reservations, or weather for its instrument.
 * Stations that only appear through a delegation are deliberately excluded.
 */
export function homeOrigins(collection: Collection, session: Session) {
  const named = collection.values.get(session.id);
  const origins = (named?.witnesses ?? []).map(row => row.origin);
  for (const row of collection.registrations.get(session.id) ?? []) {
    origins.push(...row.witnesses.map(witness => witness.origin));
  }
  for (const row of collection.sky.get(session.telescope) ?? []) {
    origins.push(...row.witnesses.map(witness => witness.origin));
  }
  return sortedOrigins(origins);
}

function disputedDelegationIds(collection: Collection, sessionId: string) {
  const ids = new Set<string>();
  for (const variants of collection.conflicts.values()) {
    if (variants.some(row => row.record.kind === "delegation" && row.record.session === sessionId)) {
      for (const row of variants) {
        if (row.record.kind === "delegation" && row.record.session === sessionId) {
          ids.add(row.record.id);
        }
      }
    }
  }
  return ids;
}

/**
 * Effective delegations for a session. A delegation is effective only when every
 * competing definition has settled to a single canonical record. Contested
 * delegation ids are reported separately and never authorize cross-station use.
 * When span bounds are supplied, only windows covering the whole span qualify.
 */
export function effectiveDelegations(collection: Collection, session: Session, spanFrom?: number, spanTo?: number) {
  const disputed = disputedDelegationIds(collection, session.id);
  const windows: DelegationWindow[] = [];
  const contested: ContestedDelegation[] = [];
  for (const row of collection.delegations.get(session.id) ?? []) {
    const record = row.record;
    if (record.kind !== "delegation" || disputed.has(record.id)) {
      continue;
    }
    if (spanFrom !== undefined && spanTo !== undefined
      && (record.from > spanFrom || record.to < spanTo)) {
      continue;
    }
    windows.push({ id: record.id, origin: record.origin, from: record.from, to: record.to,
      evidence: row.witnesses.slice() });
  }
  for (const variants of collection.conflicts.values()) {
    const rows = variants.filter(row => row.record.kind === "delegation" && row.record.session === session.id);
    if (!rows.length) {
      continue;
    }
    const groups = new Map<string, ContestedDelegation>();
    for (const row of rows) {
      const record = row.record as Extract<SignedItem["record"], { kind: "delegation" }>;
      const entry = groups.get(record.id) ?? { id: record.id, origin: record.origin, variants: [] };
      entry.variants.push({ from: record.from, to: record.to, evidence: row.witnesses.slice() });
      groups.set(record.id, entry);
    }
    contested.push(...groups.values());
  }
  windows.sort((a, b) => a.id.localeCompare(b.id, "en"));
  contested.sort((a, b) => a.id.localeCompare(b.id, "en"));
  return {
    windows,
    contested: contested.map(row => ({
      ...row,
      variants: row.variants.sort((a, b) => a.from - b.from || a.to - b.to),
    })),
  };
}

function windowsFor(windows: DelegationWindow[], origin: string, from: number, to: number) {
  return windows.filter(row => row.origin === origin && row.from <= from && row.to >= to);
}

/**
 * Whether the session operates under delegation control. Only when at least one
 * delegation record (settled or contested) names the session do cross-station
 * origins require an effective window; otherwise every contributing station is
 * treated as one of the classroom's own trusted stations.
 */
function delegationRegime(collection: Collection, sessionId: string) {
  if ((collection.delegations.get(sessionId) ?? []).length) {
    return true;
  }
  for (const variants of collection.conflicts.values()) {
    if (variants.some(row => row.record.kind === "delegation" && row.record.session === sessionId)) {
      return true;
    }
  }
  return false;
}

/**
 * Attribute every witness of one capture to the station that actually emitted it.
 * Stations whose records also carry the session's own roster or schedule are
 * home stations and always stand. Under delegation control a foreign witness
 * stands only when an effective, uncontested delegation covers that station for
 * the whole capture. Witnesses without a basis are isolated rather than allowed
 * to poison the lesson.
 */
export function attributeCapture(collection: Collection, session: Session,
  item: SignedItem<Capture>): CaptureAttribution {
  const home = homeOrigins(collection, session);
  const { windows, contested } = effectiveDelegations(collection, session);
  const strict = delegationRegime(collection, session.id);
  const byOrigin = new Map<string, Original[]>();
  for (const witness of item.witnesses) {
    const rows = byOrigin.get(witness.origin) ?? [];
    rows.push(witness);
    byOrigin.set(witness.origin, rows);
  }
  const origins: OriginAttribution[] = [];
  const trusted: Original[] = [];
  const quarantined: Original[] = [];
  const used = new Set<string>();
  let sawHome = false;
  let sawDelegated = false;
  for (const [origin, witnesses] of Array.from(byOrigin).sort(([a], [b]) => a.localeCompare(b, "en"))) {
    const covering = windowsFor(windows, origin, item.record.from, item.record.to)
      .map(row => row.id).sort();
    const standing: OriginStanding = home.includes(origin) ? "home"
      : covering.length ? "delegated"
      : strict ? "unattested" : "home";
    origins.push({ origin, standing, covering,
      ordinal: witnesses.map(row => row.ordinal).sort((a, b) => a - b),
      witness: dedup(witnesses).slice().sort(dedupCompare) });
    if (standing === "home") {
      sawHome = true;
      trusted.push(...witnesses);
    } else if (standing === "delegated") {
      sawDelegated = true;
      trusted.push(...witnesses);
      for (const id of covering) {
        used.add(id);
      }
    } else {
      quarantined.push(...witnesses);
    }
  }
  const category: CaptureAttribution["category"] = sawHome ? "home"
    : sawDelegated ? "delegated" : "unattested";
  return { id: item.record.id, category, home, trusted: dedup(trusted),
    quarantined: dedup(quarantined),
    delegations: windows.filter(row => used.has(row.id)), contested, origins };
}

export interface ScopedCaptures {
  /** Captures admitted as evidence for this session, including trusted delegation material. */
  admitted: SignedItem<Capture>[];
  /** Same-number material that belongs to a different parallel lesson. */
  parallel: ParallelMaterial[];
  /** Cross-station records with no effective delegation covering their window. */
  quarantined: QuarantineLine[];
  /** Genuine same-session disputes that still require human resolution. */
  disputes: { id: string; evidence: Original[] }[];
}

/**
 * Scope conflict groups. Records whose session points at a parallel lesson are
 * kept apart with their real origin and never block this lesson. Same-session
 * foreign records are admitted only while an effective delegation backs them;
 * otherwise they are quarantined as insufficiently corroborated.
 */
export function scopeCaptureConflicts(collection: Collection, session: Session): ScopedCaptures {
  const admitted: SignedItem<Capture>[] = [];
  const parallel: ParallelMaterial[] = [];
  const quarantined: QuarantineLine[] = [];
  const disputes: ScopedCaptures["disputes"] = [];
  for (const [id, variants] of collection.conflicts) {
    const captures = variants.filter((row): row is SignedItem<Capture> => row.record.kind === "capture");
    if (!captures.length) {
      continue;
    }
    const local = captures.filter(row => row.record.session === session.id);
    const others = captures.filter(row => row.record.session !== session.id);
    for (const row of others) {
      parallel.push({ id, session: row.record.session,
        origins: sortedOrigins(row.witnesses.map(witness => witness.origin)),
        reason: "parallel-session same-number record", evidence: row.witnesses.slice() });
    }
    if (!local.length) {
      continue;
    }
    if (local.length > 1) {
      disputes.push({ id, evidence: dedup(local.flatMap(row => row.witnesses)) });
      continue;
    }
    const only = local[0];
    const verdict = attributeCapture(collection, session, only);
    if (verdict.category === "unattested") {
      quarantined.push({ id, record: only.record, session: only.record.session,
        origins: verdict.origins.map(row => row.origin),
        reason: "no delegation covers this station window",
        evidence: only.witnesses.slice() });
      continue;
    }
    admitted.push(only);
  }
  parallel.sort((a, b) => a.id.localeCompare(b.id, "en") || a.session.localeCompare(b.session, "en"));
  quarantined.sort((a, b) => a.id.localeCompare(b.id, "en"));
  disputes.sort((a, b) => a.id.localeCompare(b.id, "en"));
  return { admitted, parallel, quarantined, disputes };
}

/**
 * Review-facing explanation of the effective delegation scope for a session,
 * including the home stations, valid windows, contested windows and the
 * attribution of every capture seen for the session.
 */
export function delegationReport(collection: Collection, sessionId: string, cap: number) {
  code(sessionId);
  count(cap, 1, 200, "delegation report limit");
  const named = collection.values.get(sessionId);
  if (named?.record.kind !== "session") {
    return { ok: false as const, session: sessionId, reason: "unknown session" };
  }
  const session = named.record;
  const { windows, contested } = effectiveDelegations(collection, session);
  const scoped = scopeCaptureConflicts(collection, session);
  const indexed = (collection.captures.get(sessionId) ?? []).map(item => attributeCapture(collection, session, item));
  const all = indexed.concat(scoped.admitted.map(item => attributeCapture(collection, session, item)));
  const unique = new Map(all.map(row => [row.id, row]));
  const captures = Array.from(unique.values()).sort((a, b) => a.id.localeCompare(b.id, "en"));
  const rows = captures.slice(0, cap);
  return {
    ok: true as const,
    session: sessionId,
    homeStations: homeOrigins(collection, session),
    delegations: windows,
    contested,
    captures: rows,
    omitted: captures.length - rows.length,
    quarantined: scoped.quarantined,
    parallel: scoped.parallel,
  };
}
