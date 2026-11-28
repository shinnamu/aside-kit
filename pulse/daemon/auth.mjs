import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function ensureStateDir(stateDir) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(stateDir, 0o700);
  } catch {
    // ignore if owned by another user
  }
  return stateDir;
}

export function atomicWriteFileSync(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  try {
    fs.chmodSync(tmpPath, mode);
  } catch {
    // ignore
  }
  fs.renameSync(tmpPath, filePath);
}

export function loadOrCreateToken(stateDir) {
  ensureStateDir(stateDir);
  const tokenPath = path.join(stateDir, 'daemon.token');
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length > 0) {
      try {
        fs.chmodSync(tokenPath, 0o600);
      } catch {
        // ignore
      }
      return existing;
    }
  }
  const token = crypto.randomBytes(32).toString('hex');
  atomicWriteFileSync(tokenPath, `${token}\n`, 0o600);
  return token;
}

export function verifyBearerHeader(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || typeof expectedToken !== 'string' || expectedToken.length === 0) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/.exec(authHeader.trim());
  if (!match) {
    return false;
  }
  const provided = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(provided, expected);
}
