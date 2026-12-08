import { request as undiciRequest, type Dispatcher } from 'undici';
import {
  assertHostnameResolvesPublic,
  parseAndValidateProxyUrl,
  type SsrfOptions,
} from '../../lib/ssrf.js';
import { badGateway, badRequest, gatewayTimeout } from '../../lib/errors.js';
import {
  buildUpstreamHeaders,
  stripCrossOriginAuthHeaders,
} from './profiles.js';
import type { ProxyProfile } from './schemas.js';

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface SafeUpstreamResult {
  finalUrl: string;
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Dispatcher.ResponseData['body'];
}

/**
 * Executes an SSRF-checked upstream HTTP request with manual redirect validation.
 * Every hop is validated to be public HTTPS (unless test-only override is set)
 * and resolves strictly to public IP addresses via the SSRF-safe dispatcher.
 */
export async function executeSafeUpstreamRequest(params: {
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  profile: ProxyProfile;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array;
  dispatcher: Dispatcher;
  signal: AbortSignal;
  ssrfOptions?: SsrfOptions;
}): Promise<SafeUpstreamResult> {
  let currentUrl = parseAndValidateProxyUrl(params.url, params.ssrfOptions);
  let currentMethod = params.method;
  let currentBody = params.body;
  let currentHeaders = buildUpstreamHeaders(currentUrl, params.profile, params.headers);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertHostnameResolvesPublic(currentUrl.hostname, params.ssrfOptions);

    let res: Dispatcher.ResponseData;
    try {
      res = await undiciRequest(currentUrl.toString(), {
        method: currentMethod,
        headers: currentHeaders,
        body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
        dispatcher: params.dispatcher,
        signal: params.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AppError') throw err;
      if (params.signal.aborted) {
        throw gatewayTimeout('Upstream request timed out or was aborted');
      }
      // Surface SSRF blocks thrown inside the custom undici lookup callback
      const cause = (err as { cause?: Error })?.cause;
      if (cause && cause.name === 'AppError') throw cause;
      throw badGateway(`Upstream request failed: ${(err as Error).message}`);
    }

    const locationHeader = res.headers['location'];
    const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;

    if (REDIRECT_STATUSES.has(res.statusCode) && location) {
      // Safely drain redirect body so socket returns to pool without unhandled AbortError
      res.body.on('error', () => {});
      await res.body.dump().catch(() => {});
      if (hop === MAX_REDIRECTS) {
        throw badGateway('Upstream exceeded maximum redirect hops', 'TOO_MANY_REDIRECTS');
      }

      const nextUrl = parseAndValidateProxyUrl(
        new URL(location, currentUrl).toString(),
        params.ssrfOptions
      );

      // Strip credentials if redirecting across origins
      if (nextUrl.origin !== currentUrl.origin) {
        currentHeaders = stripCrossOriginAuthHeaders(currentHeaders);
      }

      if (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
        delete currentHeaders['content-type'];
      }

      currentUrl = nextUrl;
      continue;
    }

    return {
      finalUrl: currentUrl.toString(),
      statusCode: res.statusCode,
      headers: res.headers,
      body: res.body,
    };
  }

  throw badGateway('Redirect resolution failed');
}

export async function readBoundedBody(
  body: Dispatcher.ResponseData['body'],
  maxBytes: number
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  body.on('error', () => {});
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      body.destroy();
      throw badRequest(
        `Upstream response exceeded maximum allowed size (${maxBytes} bytes)`,
        'UPSTREAM_TOO_LARGE'
      );
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, total);
}
