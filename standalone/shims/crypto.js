import { Buffer } from 'buffer';
import { notAvailable } from './node-misc.js';
import { hash as sha256, pbkdf2 } from 'fast-sha256';

export function randomBytes(n) { const b = Buffer.alloc(n); globalThis.crypto.getRandomValues(b); return b; }
export function createHash() {
  const parts = [];
  return {
    update(d) { parts.push(Buffer.from(d)); return this; },
    digest(enc) { const h = Buffer.from(sha256(Buffer.concat(parts))); return enc ? h.toString(enc) : h; },
  };
}
// The browser edition has no server password; PBKDF2-SHA256 stands in for scrypt.
export function scryptSync(pw, salt, len) { return Buffer.from(pbkdf2(Buffer.from(String(pw)), Buffer.from(String(salt)), 20000, len)); }
export function timingSafeEqual(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i]; return r === 0; }
export function randomUUID() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80; // RFC 9562 version 4
  return b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
// Only the ChatGPT sign-in checks signatures, and it needs the server or desktop edition.
export const createPublicKey = notAvailable;
export const verify = notAvailable;
export default { randomBytes, randomUUID, createHash, scryptSync, timingSafeEqual, createPublicKey, verify };
