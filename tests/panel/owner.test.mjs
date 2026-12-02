import test from "node:test";
import assert from "node:assert/strict";
import { actorId, allowAnyUser, isOwner, ownerConfigured, ownerId } from "../../panel/slack/owner.mjs";

const OWNER = "U0123456789";

test("owner check is fail-closed when SLACK_OWNER_ID is missing", () => {
  const env = {};
  assert.equal(ownerId(env), "");
  assert.equal(ownerConfigured(env), false);
  assert.equal(isOwner(OWNER, env), false);
  assert.equal(isOwner("", env), false);
});

test("owner check accepts only the configured Slack user id", () => {
  const env = { SLACK_OWNER_ID: ` ${OWNER} ` };
  assert.equal(ownerId(env), OWNER);
  assert.equal(ownerConfigured(env), true);
  assert.equal(isOwner(OWNER, env), true);
  assert.equal(isOwner("U9999999999", env), false);
});

test("ALLOW_ANY_USER=1 is the only explicit unsafe override", () => {
  assert.equal(allowAnyUser({ ALLOW_ANY_USER: "1" }), true);
  assert.equal(isOwner("U9999999999", { ALLOW_ANY_USER: "1" }), true);
  assert.equal(ownerConfigured({ ALLOW_ANY_USER: "1" }), true);
  for (const value of ["0", "true", "yes", ""]) {
    assert.equal(allowAnyUser({ ALLOW_ANY_USER: value }), false);
  }
});

test("actorId reads common Slack payload shapes", () => {
  assert.equal(actorId({ user: OWNER }), OWNER);
  assert.equal(actorId({ user: { id: OWNER } }), OWNER);
  assert.equal(actorId({ user_id: OWNER }), OWNER);
  assert.equal(actorId({ user: { user_id: OWNER } }), OWNER);
  assert.equal(actorId({}), "");
});
