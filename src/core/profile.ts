import type { CredentialsFile } from './claudeFiles';

export interface TokenOwner {
  accountUuid: string;
  organizationUuid: string;
  email?: string;
}

export type IdentifyTokenOwner = (credentials: CredentialsFile) => Promise<TokenOwner | undefined>;

const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';

/**
 * Pergunta à API da Anthropic a quem pertence o access token (mesmo endpoint que o Claude Code usa).
 * Sem rede, token expirado ou resposta inesperada → undefined; quem chama decide o que fazer.
 */
export function createProfileIdentifier(fetchImpl: typeof fetch = fetch, timeoutMs = 5000): IdentifyTokenOwner {
  return async (credentials) => {
    try {
      const res = await fetchImpl(PROFILE_URL, {
        headers: {
          Authorization: `Bearer ${credentials.claudeAiOauth.accessToken}`,
          'anthropic-beta': 'oauth-2025-04-20',
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return undefined;
      const body = (await res.json()) as { account?: { uuid?: unknown; email?: unknown }; organization?: { uuid?: unknown } };
      const accountUuid = body.account?.uuid;
      const organizationUuid = body.organization?.uuid;
      if (typeof accountUuid !== 'string' || typeof organizationUuid !== 'string') return undefined;
      return {
        accountUuid,
        organizationUuid,
        email: typeof body.account?.email === 'string' ? body.account.email : undefined,
      };
    } catch {
      return undefined;
    }
  };
}
