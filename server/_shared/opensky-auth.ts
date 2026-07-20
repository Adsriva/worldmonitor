/**
 * OpenSky Network OAuth2 client-credentials token manager.
 *
 * OpenSky retired basic-auth username/password in favor of short-lived
 * (~30 min) OAuth access tokens minted via a client_credentials grant.
 * This module mirrors the acled-auth.ts pattern: an in-memory L1 cache
 * plus a Redis L2 cache (so a fresh token survives Vercel Edge cold
 * starts) with de-duplicated concurrent refreshes.
 *
 * Used as a direct-to-OpenSky fallback (list-military-flights.ts) when
 * no WS_RELAY_URL relay is configured — e.g. local `npm run dev` without
 * the Railway relay running. See docs/relay-parameters.mdx for the
 * relay-based production path, which does its own independent token
 * management in scripts/ais-relay.cjs.
 */

import { CHROME_UA } from './constants';
import { getCachedJson, setCachedJson } from './redis';

const OPENSKY_TOKEN_URL =
  'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';

/** Refresh 60 seconds before the token actually expires. */
const EXPIRY_MARGIN_MS = 60_000;

/** Redis cache key for the OpenSky OAuth token state. */
const REDIS_CACHE_KEY = 'opensky:oauth:token';

/** Cache token in Redis just under its typical ~30 min lifetime. */
const REDIS_TTL_SECONDS = 25 * 60;

interface TokenState {
  accessToken: string;
  /** Absolute timestamp (ms) when the access token expires. */
  expiresAt: number;
}

interface OpenSkyTokenResponse {
  access_token?: string;
  expires_in?: number;
}

/** In-memory fast-path cache. Acts as L1; Redis is L2. */
let memCached: TokenState | null = null;
let refreshPromise: Promise<string | null> | null = null;

async function requestOpenSkyToken(
  clientId: string,
  clientSecret: string,
): Promise<OpenSkyTokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  });
  const resp = await fetch(OPENSKY_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': CHROME_UA,
    },
    body,
    signal: AbortSignal.timeout(15_000),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`OpenSky OAuth token exchange failed (${resp.status}): ${text.slice(0, 200)}`);
  }

  return (await resp.json()) as OpenSkyTokenResponse;
}

async function cacheToRedis(state: TokenState): Promise<void> {
  try {
    await setCachedJson(REDIS_CACHE_KEY, state, REDIS_TTL_SECONDS);
  } catch (err) {
    console.warn('[opensky-auth] Failed to cache token in Redis', err);
  }
}

async function restoreFromRedis(): Promise<TokenState | null> {
  try {
    const data = await getCachedJson(REDIS_CACHE_KEY);
    if (
      data &&
      typeof data === 'object' &&
      'accessToken' in (data as Record<string, unknown>) &&
      'expiresAt' in (data as Record<string, unknown>)
    ) {
      return data as TokenState;
    }
  } catch (err) {
    console.warn('[opensky-auth] Failed to restore token from Redis', err);
  }
  return null;
}

/**
 * Returns a valid OpenSky access token for OPENSKY_CLIENT_ID/OPENSKY_CLIENT_SECRET,
 * or null if the credentials are not configured or the exchange fails.
 *
 * Caching: L1 in-memory `memCached` (fast-path within the same isolate),
 * L2 Redis (survives cold starts). Concurrent callers share one in-flight
 * refresh via `refreshPromise`.
 */
export async function getOpenSkyAccessToken(): Promise<string | null> {
  const clientId = process.env.OPENSKY_CLIENT_ID?.trim();
  const clientSecret = process.env.OPENSKY_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;

  if (memCached && Date.now() < memCached.expiresAt - EXPIRY_MARGIN_MS) {
    return memCached.accessToken;
  }

  const fromRedis = await restoreFromRedis();
  if (fromRedis && Date.now() < fromRedis.expiresAt - EXPIRY_MARGIN_MS) {
    memCached = fromRedis;
    return memCached.accessToken;
  }

  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    try {
      const data = await requestOpenSkyToken(clientId, clientSecret);
      if (!data.access_token) {
        throw new Error('OpenSky OAuth response missing access_token');
      }
      memCached = {
        accessToken: data.access_token,
        expiresAt: Date.now() + (data.expires_in ?? 1_800) * 1000,
      };
      await cacheToRedis(memCached);
      return memCached.accessToken;
    } catch (err) {
      console.error('[opensky-auth] Failed to obtain OpenSky access token', err);
      return null;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}
