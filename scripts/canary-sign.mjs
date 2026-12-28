// Weekly warrant-canary signer for nftmail.box.
//
// Signs a dated statement with the operator key and publishes it to the box,
// where nginx serves it verbatim at https://nftmail.box/canary.json.
// /api/canary then verifies the signature, the signer address and freshness
// (older than CANARY_MAX_AGE_DAYS = expired). Signing MUST stay a human act —
// a canary that signs itself is not a canary.
//
//   node scripts/canary-sign.mjs           sign + upload to the box
//   node scripts/canary-sign.mjs --print   print the JSON, upload nothing

import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { privateKeyToAccount } from 'viem/accounts';
import { verifyMessage } from 'viem';

const BOX = process.env.CANARY_BOX || 'root@46.225.158.75';
const CANARY_PATH = '/opt/ops/canary.json';
const PUBLIC_URL = 'https://nftmail.box/canary.json';
const EXPECTED_SIGNER = (
  process.env.CANARY_SIGNER || '0xf251Ca37a80200f7AfefF398DA0338f4C1f01249'
).toLowerCase();
const PRINT_ONLY = process.argv.includes('--print');

function ask(question, hidden = false) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
    if (hidden) rl._writeToOutput = () => {};
  });
}

const payload = {
  canary: 'nftmail.box',
  statement:
    'The operators of nftmail.box state that, as of the issued date, they have received ' +
    'no secret orders, subpoenas, national security letters, or other legal process they ' +
    'are barred from disclosing. This statement is re-signed weekly; if the signature is ' +
    'missing, invalid, or more than 8 days old, treat this canary as expired.',
  issuedAt: new Date().toISOString(),
};
const message = JSON.stringify(payload);

console.log('\nStatement to sign:\n');
console.log(message + '\n');

const key = await ask('Canary signer private key (hidden, not stored): ', true);
const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`);

if (account.address.toLowerCase() !== EXPECTED_SIGNER) {
  console.error(
    `\nWARNING: signer ${account.address} is not the expected signer ${EXPECTED_SIGNER}.\n` +
      'The site will report this canary as expired. Continue only if you are rotating the signer key.'
  );
  const ok = await ask('Continue anyway? (yes/no) ');
  if (ok !== 'yes') process.exit(1);
}

const signature = await account.signMessage({ message });
const file = { message, signer: account.address, signature };

const valid = await verifyMessage({ address: account.address, message, signature });
if (!valid) {
  console.error('self-check failed: signature does not verify');
  process.exit(1);
}

const json = JSON.stringify(file, null, 2) + '\n';

if (PRINT_ONLY) {
  console.log(json);
  process.exit(0);
}

const { writeFileSync, unlinkSync } = await import('node:fs');
const tmp = `/tmp/canary-${Date.now()}.json`;
writeFileSync(tmp, json, { mode: 0o600 });

execFileSync('scp', [tmp, `${BOX}:${CANARY_PATH}`], { stdio: 'inherit' });
unlinkSync(tmp);
console.log(`uploaded to ${BOX}:${CANARY_PATH}`);

const served = execFileSync('curl', ['-sf', PUBLIC_URL], { encoding: 'utf8' });
const servedJson = JSON.parse(served);
if (servedJson.signature !== signature) {
  console.error(`WARNING: ${PUBLIC_URL} does not match what was uploaded — check nginx`);
  process.exit(1);
}
console.log(`verified at ${PUBLIC_URL} — signed ${payload.issuedAt} by ${account.address}`);
