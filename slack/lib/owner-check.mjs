// Shared fail-closed owner check for all Slack entry points.
export function ownerId(env = process.env) {
  return (env.SLACK_OWNER_ID || "").trim();
}

export function allowAnyUser(env = process.env) {
  return env.ALLOW_ANY_USER === "1";
}

export function ownerConfigured(env = process.env) {
  return allowAnyUser(env) || Boolean(ownerId(env));
}

export function isOwner(user, env = process.env) {
  if (allowAnyUser(env)) return true;
  const owner = ownerId(env);
  return Boolean(owner) && user === owner;
}

export function actorId(payload = {}) {
  if (typeof payload.user === "string") return payload.user;
  return payload.user?.id || payload.user_id || payload.user?.user_id || "";
}
