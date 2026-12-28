import { NextResponse } from 'next/server';
import { verifyMessage } from 'viem';

export const runtime = 'edge';
export const revalidate = 0;

// ─── Warrant canary (DORMANT — beta/pre-launch) ─────────────────────────────
// Model: a dated statement signed weekly by CANARY_SIGNER, published as a
// static file at CANARY_URL (nginx serves /opt/ops/canary.json on the box).
// Missing, invalid, or >CANARY_MAX_AGE_DAYS old signature = expired canary.
//
// Activation checklist:
//   1. node scripts/canary-sign.mjs            (sign + upload canary.json)
//   2. CANARY_ENABLED=true in /opt/nftmail/.env, recreate the container
//   3. Uncomment <WarrantCanary /> in app/dashboard/page.tsx
//   4. Uncomment the canary-remind line in root's crontab on the box
const CANARY_URL = process.env.CANARY_URL || 'https://nftmail.box/canary.json';
const CANARY_SIGNER = (
  process.env.CANARY_SIGNER || '0xf251Ca37a80200f7AfefF398DA0338f4C1f01249'
).toLowerCase();
const MAX_AGE_MS =
  Number(process.env.CANARY_MAX_AGE_DAYS || 8) * 24 * 60 * 60 * 1000;

interface CanaryFile {
  message: string; // exact string that was signed (serialized JSON payload)
  signer: string;
  signature: `0x${string}`;
}

export async function GET() {
  if (process.env.CANARY_ENABLED !== 'true') {
    return NextResponse.json({
      alive: false,
      disabled: true,
      reason: 'warrant canary not activated (beta)',
    });
  }
  try {
    const res = await fetch(CANARY_URL, { cache: 'no-store' });
    if (!res.ok) {
      return NextResponse.json({ alive: false, reason: `canary fetch failed: HTTP ${res.status}` });
    }
    const canary = (await res.json()) as CanaryFile;
    if (!canary.message || !canary.signer || !canary.signature) {
      return NextResponse.json({ alive: false, reason: 'malformed canary file' });
    }
    const valid = await verifyMessage({
      address: canary.signer as `0x${string}`,
      message: canary.message,
      signature: canary.signature,
    });
    if (!valid || canary.signer.toLowerCase() !== CANARY_SIGNER) {
      return NextResponse.json({ alive: false, reason: 'bad signature or unexpected signer' });
    }
    const payload = JSON.parse(canary.message) as { issuedAt?: string; statement?: string };
    const issuedMs = Date.parse(payload.issuedAt || '');
    if (!Number.isFinite(issuedMs)) {
      return NextResponse.json({ alive: false, reason: 'no issuedAt in signed payload' });
    }
    const ageMs = Date.now() - issuedMs;
    const alive = ageMs >= 0 && ageMs < MAX_AGE_MS;
    return NextResponse.json({
      alive,
      signer: canary.signer,
      issuedAt: payload.issuedAt,
      ageMs,
      statement: payload.statement,
      reason: alive ? undefined : 'signature expired',
    });
  } catch {
    return NextResponse.json({ alive: false, reason: 'canary check failed' });
  }
}
