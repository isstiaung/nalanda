// Generates the key reminders are sent with (ARCH.md §16 #130): a P-256 keypair, printed as the private JWK to store as
// the PUSH_PRIVATE_KEY secret. Nothing is written to disk.
const { subtle } = globalThis.crypto;
const { privateKey } = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const { kty, crv, x, y, d } = await subtle.exportKey('jwk', privateKey);
const secret = JSON.stringify({ kty, crv, x, y, d });

console.log(`Reminders key generated.

Production — store it as a runtime secret, pasting the key below when prompted:
  npx wrangler secret put PUSH_PRIVATE_KEY

Local development — add this line to .dev.vars:
  PUSH_PRIVATE_KEY='${secret}'

The key:
${secret}

Losing it costs little: make another, and each device turns reminders on again.`);
