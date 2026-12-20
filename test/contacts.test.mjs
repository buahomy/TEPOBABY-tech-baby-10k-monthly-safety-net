// Validation for the people tracked on a saved job (server/savedJobsStore.js cleanContacts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTACT_STATUSES, cleanContacts } from "../server/savedJobsStore.js";

const person = (extra = {}) => ({ id: "c1", name: "Jordan Lee", role: "Recruiter", link: "https://www.linkedin.com/in/jordan", status: "dm_sent", note: "Sent Mon", ...extra });

test("missing contacts become an empty list", () => {
  assert.deepEqual(cleanContacts(undefined), []);
  assert.deepEqual(cleanContacts(null), []);
});

test("keeps a valid contact and stamps updatedAt", () => {
  const [c] = cleanContacts([person()]);
  assert.equal(c.name, "Jordan Lee");
  assert.equal(c.status, "dm_sent");
  assert.ok(c.updatedAt);
});

test("every status the app offers is accepted", () => {
  for (const status of CONTACT_STATUSES) assert.equal(cleanContacts([person({ status })])[0].status, status);
});

test("rejects bad input with a 400", () => {
  for (const bad of [[person({ name: "  " })], [person({ status: "ghosting" })], [person({ link: "javascript:alert(1)" })], [person({ link: "not a url" })], "x"]) {
    assert.throws(() => cleanContacts(bad), (e) => e.status === 400);
  }
});

test("caps people per job", () => {
  assert.throws(() => cleanContacts(Array.from({ length: 51 }, (_, i) => person({ id: `c${i}` }))), (e) => e.status === 400);
});

test("empty link is allowed; long notes are dropped", () => {
  const [c] = cleanContacts([person({ link: "", note: "x".repeat(1001) })]);
  assert.equal(c.link, "");
  assert.equal(c.note, "");
});
