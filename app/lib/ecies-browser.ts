/// Browser-side ECIES — mirrors workers/nftmail-email-worker ecies.ts.
///
/// v2 (current): secp256k1 via @noble/secp256k1 + HKDF + AES-256-GCM.
/// Keys are generated here in the browser and bound to the identity's on-chain
/// owner with a personal_sign attestation (buildEciesAttestation) — the worker
/// verifies the signature against the identity record on every read, so a
/// substituted key directory entry cannot MITM the inbox.
///
/// v1 (legacy): P-256 via Web Crypto — retained for DECRYPT ONLY. Envelopes
/// sealed before the migration exist at rest and keep working.
///
/// The recipient's private key (32-byte hex scalar) lives only in localStorage
/// (`nftmail-ecies-privkey:{agent}`) and is never sent to any server.

import {
  getPublicKey as secpGetPublicKey,
  getSharedSecret as secpGetSharedSecret,
  utils as secpUtils,
} from '@noble/secp256k1';

export interface EncryptedEnvelope {
  version?: 1 | 2;              // v1 envelopes predate the version field
  ephemeralPublicKey: string;   // hex, 65 bytes uncompressed
  iv: string;                   // hex, 12 bytes
  ciphertext: string;           // hex, AES-256-GCM ciphertext + 16-byte GCM tag
  tag: string;
  contentHash: string;          // SHA-256 hex of plaintext
}

// ─── Helpers ───

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

export async function sha256Hex(data: string): Promise<string> {
  const encoded = new TextEncoder().encode(data);
  const buf = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return bytesToHex(new Uint8Array(hash));
}

// ─── v1 (legacy): P-256 via Web Crypto ───

async function importPublicKey(pubHex: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    hexToBytes(pubHex).buffer as ArrayBuffer,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
}

function wrapP256PrivateKey(rawKey: Uint8Array): ArrayBuffer {
  // PKCS8 DER wrapper for a raw 32-byte P-256 private key
  const prefix = new Uint8Array([
    0x30, 0x41,
    0x02, 0x01, 0x00,
    0x30, 0x13,
    0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
    0x04, 0x27,
    0x30, 0x25,
    0x02, 0x01, 0x01,
    0x04, 0x20,
  ]);
  const merged = concatBytes(prefix, rawKey);
  return merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength) as ArrayBuffer;
}

async function importPrivateKey(privHex: string): Promise<CryptoKey> {
  const privBytes = hexToBytes(privHex);
  const pkcs8 = wrapP256PrivateKey(privBytes);
  return crypto.subtle.importKey(
    'pkcs8',
    pkcs8,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
}

async function deriveSharedKeyP256(privateKey: CryptoKey, publicKey: CryptoKey): Promise<CryptoKey> {
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: publicKey },
    privateKey,
    256
  );

  const keyMaterial = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('nftmail-ecies-v1'),
      info: new TextEncoder().encode('aes-256-gcm'),
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function decryptP256(
  envelope: EncryptedEnvelope,
  recipientPrivateKeyHex: string
): Promise<string> {
  const ephPub = await importPublicKey(envelope.ephemeralPublicKey);
  const recipientPriv = await importPrivateKey(recipientPrivateKeyHex);
  const aesKey = await deriveSharedKeyP256(recipientPriv, ephPub);

  const ivBytes = hexToBytes(envelope.iv);
  const ciphertextBytes = hexToBytes(envelope.ciphertext);
  const ivBuf = ivBytes.buffer.slice(ivBytes.byteOffset, ivBytes.byteOffset + ivBytes.byteLength) as ArrayBuffer;
  const ctBuf = ciphertextBytes.buffer.slice(ciphertextBytes.byteOffset, ciphertextBytes.byteOffset + ciphertextBytes.byteLength) as ArrayBuffer;

  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivBuf, tagLength: 128 },
    aesKey,
    ctBuf
  );

  const plaintext = new TextDecoder().decode(decrypted);

  const hash = await sha256Hex(plaintext);
  if (hash !== envelope.contentHash) {
    throw new Error('Content hash mismatch — message integrity compromised');
  }

  return plaintext;
}

// ─── v2: secp256k1 via @noble/secp256k1 ───
// HKDF salt/info strings and envelope fields must match the worker's ecies.ts
// exactly or decryption fails.

async function deriveSharedKeySecp(
  privateKeyBytes: Uint8Array,
  peerPublicKeyHex: string,
  ephemeralPublicKeyHex: string,
  recipientPublicKeyHex: string,
): Promise<CryptoKey> {
  const shared = secpGetSharedSecret(privateKeyBytes, hexToBytes(peerPublicKeyHex), true);
  const sharedX = shared.slice(1, 33);

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    sharedX,
    'HKDF',
    false,
    ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('pipes-ecies-v2'),
      info: hexToBytes(ephemeralPublicKeyHex + recipientPublicKeyHex),
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function decryptSecp(
  envelope: EncryptedEnvelope,
  recipientPrivateKeyHex: string,
): Promise<string> {
  const privClean = recipientPrivateKeyHex.startsWith('0x')
    ? recipientPrivateKeyHex.slice(2)
    : recipientPrivateKeyHex;
  const privBytes = hexToBytes(privClean);
  const recipientPub = bytesToHex(secpGetPublicKey(privBytes, false));

  const aesKey = await deriveSharedKeySecp(
    privBytes,
    envelope.ephemeralPublicKey,
    envelope.ephemeralPublicKey,
    recipientPub,
  );

  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: hexToBytes(envelope.iv), tagLength: 128 },
    aesKey,
    hexToBytes(envelope.ciphertext),
  );

  const plaintext = new TextDecoder().decode(decrypted);

  if (await sha256Hex(plaintext) !== envelope.contentHash) {
    throw new Error('Content hash mismatch — message integrity compromised');
  }
  return plaintext;
}

// ─── Public API ───

/** Decrypt an envelope, dispatching on its version (missing version = v1). */
export async function eciesDecrypt(
  envelope: EncryptedEnvelope,
  recipientPrivateKeyHex: string
): Promise<string> {
  return envelope.version === 2
    ? decryptSecp(envelope, recipientPrivateKeyHex)
    : decryptP256(envelope, recipientPrivateKeyHex);
}

/** Generate a secp256k1 key pair in the browser. */
export function generateEciesKeyPair(): { publicKey: string; privateKey: string } {
  const priv = secpUtils.randomPrivateKey();
  return {
    privateKey: bytesToHex(priv),
    publicKey: bytesToHex(secpGetPublicKey(priv, false)),
  };
}

/** Uncompressed public key for a secp256k1 private key. */
export function publicKeyFromPrivateKey(privateKeyHex: string): string {
  const clean = privateKeyHex.startsWith('0x') ? privateKeyHex.slice(2) : privateKeyHex;
  return bytesToHex(secpGetPublicKey(hexToBytes(clean), false));
}

/**
 * Canonical attestation message — byte-identical to the worker's
 * buildEciesAttestation in ecies-keys.ts. The connected wallet signs this with
 * personal_sign; the worker recovers the signer and requires it to be an
 * authorized address for the identity.
 */
export function buildEciesAttestation(agent: string, publicKey: string, issuedSecs: number): string {
  const pk = (publicKey.startsWith('0x') ? publicKey.slice(2) : publicKey).toLowerCase();
  return `nftmail.box ECIES key registration\nidentity:${agent}\npubkey:${pk}\nissued:${issuedSecs}`;
}

// ─── Key storage helpers (localStorage, scoped per agent) ───

const STORAGE_PREFIX = 'nftmail-ecies-privkey:';

export function storePrivateKey(agentName: string, privKeyHex: string): void {
  try {
    localStorage.setItem(STORAGE_PREFIX + agentName, privKeyHex);
  } catch {}
}

export function loadPrivateKey(agentName: string): string | null {
  try {
    return localStorage.getItem(STORAGE_PREFIX + agentName);
  } catch {
    return null;
  }
}

export function clearPrivateKey(agentName: string): void {
  try {
    localStorage.removeItem(STORAGE_PREFIX + agentName);
  } catch {}
}

export function hasPrivateKey(agentName: string): boolean {
  return loadPrivateKey(agentName) !== null;
}
