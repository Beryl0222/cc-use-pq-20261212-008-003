import assert from "node:assert/strict";
import test from "node:test";
import { readLog } from "../src/xml/ledger-reader.js";
import { archive, sourceLimit } from "../src/observations/archive.js";
import { limits } from "../src/xml/tokenizer.js";
import { hash } from "../src/xml/tokenizer.js";
import { fingerprint, type Capture, type Delegation, type Session, type Weather,
  type Lecturer, type Reservation, type Audit, type Evidence } from "../src/observations/schema.js";
import { assess } from "../src/lesson/review.js";
import { attributeCapture, delegationReport, effectiveDelegations,
  scopeCaptureConflicts } from "../src/lesson/delegation.js";
import { fragments, full, logs } from "../examples/fixtures.js";

const at = 180;

function delegationProject() {
  const session: Session = { kind: "session", id: "training", classId: "class-a", telescope: "sky-one",
    starts: 100, until: 160, region: "north", limit: 5 };
  const home: Capture = { kind: "capture", id: "moon", session: session.id, from: 110, to: 119,
    label: "home sweep", signal: 72, imageDigest: hash("home-image") };
  const delegated: Capture = { kind: "capture", id: "moon-delegate", session: session.id, from: 130, to: 138,
    label: "neighbour sweep", signal: 81, imageDigest: hash("foreign-image") };
  const sky: Weather = { kind: "weather", id: "clear-noon", telescope: session.telescope,
    from: 100, to: 160, clarity: 79, calibrator: "meter-z" };
  const authorize: Lecturer = { kind: "lecturer", id: "course-teacher-a", educator: "tutor-one",
    classId: session.classId, from: 109, to: 190, scope: "capture" };
  const authorizeGroup: Lecturer = { ...authorize, id: "course-teacher-b", educator: "tutor-two",
    classId: session.classId, scope: "session" };
  const homeReview: Audit = { kind: "audit", id: "readback-moon", target: home.id, at: 122,
    observer: authorize.educator, outcome: "accepted", snapshot: fingerprint(home) };
  const delegateReview: Audit = { kind: "audit", id: "readback-delegate", target: delegated.id, at: 141,
    observer: authorize.educator, outcome: "accepted", snapshot: fingerprint(delegated) };
  const sessionReview: Audit = { kind: "audit", id: "readback-class", target: session.id, at: 170,
    observer: authorizeGroup.educator, outcome: "accepted", snapshot: fingerprint(session) };
  const reservation: Reservation = { kind: "reservation", id: "app-one", classId: session.classId,
    learner: "pupil-one", session: session.id, created: 85, seats: 4 };
  const grant: Delegation = { kind: "delegation", id: "grant-ridge", session: session.id,
    origin: "ridge", from: 128, to: 140 };
  // A different classroom reuses the same short capture number on its own station.
  const parallelSession: Session = { ...session, id: "parallel", classId: "class-b", region: "south" };
  const parallelCapture: Capture = { ...home, id: home.id, session: parallelSession.id,
    label: "other classroom moon", imageDigest: hash("parallel-image") };
  const sources: Record<string, Evidence[]> = {
    session: [session, reservation],
    field: [home, sky],
    ridge: [delegated],
    teacher: [authorize, authorizeGroup, homeReview, delegateReview, sessionReview],
    grants: [grant],
    othertown: [parallelSession, parallelCapture],
  };
  return { session, home, delegated, sky, grant, parallelSession, parallelCapture, sources };
}

test("effective delegation admits the entrusted station's capture with its real origin", () => {
  const f = delegationProject();
  const data = logs(f.sources, 3);
  const report = assess(data, f.session.id, at);
  assert.equal(report.status, "ready");
  const cross = report.records.find(row => row.id === f.delegated.id);
  assert.ok(cross);
  assert.equal(cross.state, "verified");
  assert.equal(cross.provenance, "delegated");
  assert.deepEqual(cross.attribution.map(row => [row.origin, row.standing]), [["ridge", "delegated"]]);
  assert.deepEqual(report.crossStation[0].delegations.map(row => row.id), [f.grant.id]);
  assert.ok(report.delegations.some(row => row.id === f.grant.id && row.origin === "ridge"));
  const homeRow = report.records.find(row => row.id === f.home.id)!;
  assert.equal(homeRow.provenance, "home");
});

test("same-number capture from a parallel lesson is separated and cannot block this classroom", () => {
  const f = delegationProject();
  const data = logs(f.sources, 5);
  const scoped = scopeCaptureConflicts(data, f.session);
  assert.equal(scoped.disputes.length, 0);
  assert.deepEqual(scoped.parallel.map(row => [row.id, row.session, row.origins]),
    [[f.home.id, f.parallelSession.id, ["othertown"]]]);
  const report = assess(data, f.session.id, at);
  assert.equal(report.status, "ready");
  assert.deepEqual(report.conflicts, []);
  assert.equal(report.parallel[0].reason, "parallel-session same-number record");
  // The parallel lesson's material is never cited as evidence for this session.
  assert.ok(!report.evidence.some(row => row.origin === "othertown"));
});

test("cross-station capture without a covering delegation is quarantined, not a blocker", () => {
  const f = delegationProject();
  // Grant starts after the delegated capture began, so it no longer covers the window.
  const lateGrant: Delegation = { ...f.grant, from: 134 };
  const data = logs({ ...f.sources, grants: [lateGrant] });
  const report = assess(data, f.session.id, at);
  // The independent home classroom still qualifies on its own home material.
  assert.equal(report.status, "ready");
  assert.deepEqual(report.quarantined.map(line => line.id), [f.delegated.id]);
  assert.equal(report.quarantined[0].reason, "no delegation covers this station window");
  assert.deepEqual(report.records.map(row => row.id), [f.home.id]);
  assert.ok(!report.evidence.some(row => row.origin === "ridge"));
});

test("contested delegations never authorize cross-station evidence", () => {
  const f = delegationProject();
  const rival: Delegation = { ...f.grant, id: f.grant.id, from: 132, to: 136 };
  const data = logs({ ...f.sources, mirror: [rival] });
  const { windows, contested } = effectiveDelegations(data, f.session);
  assert.equal(windows.length, 0);
  assert.equal(contested[0].id, f.grant.id);
  const report = assess(data, f.session.id, at);
  assert.equal(report.status, "ready");
  assert.ok(report.contestedDelegations.some(row => row.id === f.grant.id));
  assert.ok(report.quarantined.some(line => line.id === f.delegated.id));
});

test("attribution survives reverse arrival, duplicates and every byte partition", () => {
  const f = delegationProject();
  const reference = assess(logs(f.sources, 7), f.session.id, at);
  const reversedNames = Object.keys(f.sources).reverse();
  const reversed = archive(reversedNames.map(name => readLog(name, fragments(full(f.sources[name]), 1))));
  assert.deepEqual(assess(reversed, f.session.id, at), reference);
  for (const size of [1, 2, 4, 13, 64, 4096]) {
    const chopped = logs(f.sources, size);
    assert.deepEqual(assess(chopped, f.session.id, at), reference);
  }
  // Repeated witnesses from the same entrusted station retain every physical
  // ordinal (actual attribution), while identical records stay grouped as one.
  const duplicated = logs({ ...f.sources, ridge: [f.delegated, f.delegated] });
  const verdict = attributeCapture(duplicated, f.session,
    duplicated.values.get(f.delegated.id) as never);
  assert.equal(verdict.category, "delegated");
  assert.equal(duplicated.values.get(f.delegated.id)?.witnesses.length, 2);
  assert.deepEqual(verdict.trusted.map(row => row.ordinal), [1, 2]);
  assert.equal(assess(duplicated, f.session.id, at).status, "ready");
});

test("delegation report explains raw provenance and byte ranges for re-checking", () => {
  const f = delegationProject();
  const data = logs(f.sources, 11);
  const report = delegationReport(data, f.session.id, 20);
  assert.equal(report.ok, true);
  if (report.ok) {
    assert.deepEqual(report.homeStations, ["field", "session"]);
    const cross = report.captures.find(row => row.id === f.delegated.id)!;
    assert.equal(cross.category, "delegated");
    const witness = cross.origins[0].witness[0];
    assert.equal(witness.origin, "ridge");
    assert.ok(witness.to > witness.from && witness.ordinal >= 1);
    assert.equal(report.parallel[0].session, f.parallelSession.id);
  }
  assert.equal(delegationReport(data, "missing", 10).ok, false);
});

test("intake is capped at sixteen sources and twenty-four mebibytes in total", () => {
  assert.equal(sourceLimit, 16);
  const one = readLog("station-aa", [full([])]);
  const many = Array.from({ length: sourceLimit + 1 }, (_, index) =>
    readLog("station-" + index.toString(16), [full([])]));
  assert.equal(archive(many.slice(0, sourceLimit)).sources.length, sourceLimit);
  assert.throws(() => archive(many), /source budget/);
  assert.equal(limits.collection, 24 * 1024 * 1024);
  void one;
});
