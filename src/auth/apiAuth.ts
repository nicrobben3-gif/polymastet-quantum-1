/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type ApiAuthErrorCode = 'API_AUTH_NOT_CONFIGURED' | 'API_AUTH_REQUIRED';

export interface IApiAuthResult {
  allowed: boolean;
  status?: 401 | 503;
  code?: ApiAuthErrorCode;
  message?: string;
}

interface IAuthRequest {
  headers: Record<string, string | string[] | undefined>;
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] || '';
  return value || '';
}

function tokensMatch(provided: string, expected: string): boolean {
  let diff = provided.length ^ expected.length;
  const max = Math.max(provided.length, expected.length);
  for (let i = 0; i < max; i++) {
    diff |= (provided.charCodeAt(i) || 0) ^ (expected.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * Server-side gate for sensitive POST endpoints.
 * Requires API_AUTH_TOKEN in the server environment. Missing configuration
 * fails closed so the endpoint is never open by default.
 */
export function checkApiRequestAuth(req: IAuthRequest): IApiAuthResult {
  const expected = (typeof process !== 'undefined' && process.env?.API_AUTH_TOKEN ? process.env.API_AUTH_TOKEN : '').trim();
  if (!expected) {
    return {
      allowed: false,
      status: 503,
      code: 'API_AUTH_NOT_CONFIGURED',
      message: '[API_AUTH_NOT_CONFIGURED] Server API access is locked because API_AUTH_TOKEN is not set. Set API_AUTH_TOKEN in the server environment and restart.'
    };
  }

  const apiKey = headerValue(req.headers['x-api-key']).trim();
  const authorization = headerValue(req.headers['authorization']).trim();
  const bearer = authorization.toLowerCase().startsWith('bearer ')
    ? authorization.slice(7).trim()
    : '';
  const provided = apiKey || bearer;

  if (!provided || !tokensMatch(provided, expected)) {
    return {
      allowed: false,
      status: 401,
      code: 'API_AUTH_REQUIRED',
      message: '[API_AUTH_REQUIRED] Missing or invalid API token. Send Authorization: Bearer <token> or X-API-Key: <token>.'
    };
  }

  return { allowed: true };
}
