import assert from "node:assert/strict";
import { assess } from "../src/lesson/review.js";
import { issue, verify } from "../src/custody/snapshot.js";
import { certifyPacket, studyPacket } from "../src/custody/transcript.js";
import { hash } from "../src/xml/tokenizer.js";
import type { Audit, Capture, Delegation, Session } from "../src/observations/schema.js";
import { fingerprint } from "../src/observations/schema.js";
import { logs, project } from "./fixtures.js";
import { delegationReport } from "../src/lesson/delegation.js";

const sample = project();
const coarse = logs(sample.sources, 16384);
const fine = logs(sample.sources, 1);
assert.deepEqual(assess(coarse, "training", 180), assess(fine, "training", 180));
const receipt = issue(coarse, "training", 180);
assert.ok(receipt);
assert.deepEqual(verify(fine, receipt), { valid: true });
const output = studyPacket(coarse, receipt, 16_000);
assert.equal(output.ready, true);
assert.equal(certifyPacket(Buffer.from(output.xml), receipt).valid, true);
assert.equal(studyPacket(fine, receipt, output.bytes - 1).ready, false);
const missing = logs({ ...sample.sources, field: [sample.capture, { ...sample.sky, from: 111 }] }, 2);
const next = assess(missing, "training", 180);
assert.equal(next.status, "pending");
assert.equal(issue(missing, "training", 180), null);

// A delegated neighbour station contributes a short clip; an unbacked
// parallel-class same-number record must not block the independent classroom.
const dSession: Session = sample.session;
const delegatedCapture: Capture = { kind: "capture", id: "ridge-clip", session: dSession.id,
  from: 130, to: 138, label: "entrusted ridge sweep", signal: 81, imageDigest: hash("ridge-image") };
const grant: Delegation = { kind: "delegation", id: "ridge-grant", session: dSession.id,
  origin: "ridge", from: 128, to: 140 };
const parallelSession: Session = { ...dSession, id: "parallel-class", classId: "class-b", region: "south" };
const parallelCapture: Capture = { ...sample.capture, session: parallelSession.id,
  label: "parallel lesson moon", imageDigest: hash("parallel-image") };
const ridgeAudit: Audit = { kind: "audit", id: "readback-ridge", target: delegatedCapture.id, at: 142,
  observer: sample.authorize.educator, outcome: "accepted", snapshot: fingerprint(delegatedCapture) };
const delegated = logs({
  ...sample.sources,
  ridge: [delegatedCapture],
  grants: [grant],
  teacher: [...sample.sources.teacher, ridgeAudit],
  neighbour: [parallelSession, parallelCapture],
}, 1);
const delegatedReview = assess(delegated, "training", 180);
assert.equal(delegatedReview.status, "ready");
assert.equal(delegatedReview.records.find(row => row.id === "ridge-clip")?.provenance, "delegated");
assert.deepEqual(delegatedReview.parallel.map(row => [row.id, row.session]),
  [[sample.capture.id, parallelSession.id]]);
const explanation = delegationReport(delegated, "training", 20);
assert.equal(explanation.ok, true);
if (explanation.ok) {
  assert.deepEqual(explanation.homeStations, ["field", "session"]);
  assert.equal(explanation.captures.find(row => row.id === "ridge-clip")?.category, "delegated");
}
const unbacked = logs({ ...sample.sources, ridge: [delegatedCapture],
  grants: [{ ...grant, from: 134 }] }, 3);
const unbackedReview = assess(unbacked, "training", 180);
assert.equal(unbackedReview.status, "ready");
assert.deepEqual(unbackedReview.quarantined.map(row => row.id), ["ridge-clip"]);
assert.ok(!unbackedReview.evidence.some(row => row.origin === "ridge"));
console.log(JSON.stringify({ coarseEqualsFine: true, accepted: receipt.material.length,
  receipt: receipt.digest, bytes: output.bytes, partial: next.status,
  delegated: delegatedReview.status, quarantined: unbackedReview.quarantined.length }));
