import { createHash, randomBytes } from 'node:crypto';

// Codes are short-lived bearer secrets. Only hashes live in Hub memory; restart
// invalidates outstanding codes and a successful redemption consumes the code.
export function createPairingCodes({ now = Date.now, ttlMs = 600_000, maxOutstanding = 100 } = {}) {
  const codes = new Map();
  const hash = value => createHash('sha256').update(value).digest('hex');
  const clean = () => { for (const [key, expires] of codes) if (expires <= now()) codes.delete(key); };
  function issue() {
    clean();
    if (codes.size >= maxOutstanding) throw Object.assign(new Error('pairing-capacity'), { code: 'pairing-capacity' });
    const code = randomBytes(32).toString('base64url');
    codes.set(hash(code), now() + ttlMs);
    return { code, expires_in: Math.floor(ttlMs / 1000) };
  }
  function redeem(code) {
    clean();
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) return false;
    return codes.delete(hash(code));
  }
  return { issue, redeem };
}
