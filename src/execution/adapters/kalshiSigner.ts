/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Kalshi Trade API v2 request signing.
 * RSA-PSS with SHA-256 (MGF1-SHA256, salt length = digest length) over:
 *   `${timestampMs}${METHOD}${path}`  (path from API root, without query string)
 */

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const normalized = pem.replace(/\\n/g, '\n').trim();
  if (normalized.includes('BEGIN RSA PRIVATE KEY')) {
    throw new Error('KALSHI_RSA_PRIVATE_KEY must be a PKCS#8 PEM key (BEGIN PRIVATE KEY), not PKCS#1.');
  }
  const match = normalized.match(/-----BEGIN [^-]+-----([\s\S]+?)-----END [^-]+-----/);
  if (!match) {
    throw new Error('KALSHI_RSA_PRIVATE_KEY is not a valid PEM key.');
  }
  const binary = atob(match[1].replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export async function kalshiAuthHeaders(
  apiKey: string,
  privateKeyPem: string,
  method: string,
  requestUrl: string
): Promise<Record<string, string>> {
  const timestamp = Date.now().toString();
  // Sign the full path from the API root, without query parameters.
  const path = new URL(requestUrl).pathname;
  const message = `${timestamp}${method.toUpperCase()}${path}`;

  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8(privateKeyPem),
    { name: 'RSA-PSS', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 32 },
    key,
    new TextEncoder().encode(message)
  );

  return {
    'KALSHI-ACCESS-KEY': apiKey,
    'KALSHI-ACCESS-TIMESTAMP': timestamp,
    'KALSHI-ACCESS-SIGNATURE': bytesToBase64(new Uint8Array(signature))
  };
}
