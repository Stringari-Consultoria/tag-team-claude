import type { CredentialsFile } from './claudeFiles';

/** Mesmos valores do Claude Code (TOKEN_URL e CLIENT_ID de produção). */
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

export type RefreshResult =
  | { kind: 'ok'; credentials: CredentialsFile }
  /** Refresh token recusado (expirado, revogado ou já girado): só um login novo resolve. */
  | { kind: 'invalid'; status: number }
  /** Rede, timeout ou erro do servidor: tentar de novo depois. */
  | { kind: 'error'; message: string };

export type RefreshTokens = (credentials: CredentialsFile) => Promise<RefreshResult>;

export function createTokenRefresher(fetchImpl: typeof fetch = fetch, now: () => number = Date.now, timeoutMs = 30000): RefreshTokens {
  return async (credentials) => {
    const oauth = credentials.claudeAiOauth;
    const scopes = Array.isArray(oauth.scopes) ? (oauth.scopes as string[]) : undefined;
    const body: Record<string, string> = {
      grant_type: 'refresh_token',
      refresh_token: oauth.refreshToken,
      client_id: typeof oauth.clientId === 'string' ? oauth.clientId : CLIENT_ID,
    };
    if (scopes?.length) body.scope = scopes.join(' ');

    let res: Response;
    try {
      res = await fetchImpl(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return { kind: 'error', message: (err as Error).message };
    }

    if (res.status === 400 || res.status === 401) {
      const data = (await res.json().catch(() => ({}))) as { error?: unknown };
      // 400 sem invalid_grant pode ser outra coisa (ex.: escopo); não condena a conta por isso.
      if (res.status === 401 || data.error === 'invalid_grant') return { kind: 'invalid', status: res.status };
      return { kind: 'error', message: `HTTP ${res.status} ${String(data.error ?? '')}`.trim() };
    }
    if (!res.ok) return { kind: 'error', message: `HTTP ${res.status}` };

    const data = (await res.json().catch(() => undefined)) as
      | { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; refresh_token_expires_in?: unknown; scope?: unknown }
      | undefined;
    if (!data || typeof data.access_token !== 'string' || typeof data.expires_in !== 'number') {
      return { kind: 'error', message: 'resposta inesperada do servidor OAuth' };
    }
    const t = now();
    return {
      kind: 'ok',
      credentials: {
        ...credentials,
        claudeAiOauth: {
          ...oauth,
          accessToken: data.access_token,
          refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : oauth.refreshToken,
          expiresAt: t + data.expires_in * 1000,
          refreshTokenExpiresAt:
            typeof data.refresh_token_expires_in === 'number' ? t + data.refresh_token_expires_in * 1000 : oauth.refreshTokenExpiresAt,
          scopes: typeof data.scope === 'string' ? data.scope.split(' ').filter(Boolean) : oauth.scopes,
        },
      },
    };
  };
}
