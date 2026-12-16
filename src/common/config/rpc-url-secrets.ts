// Extract credentials independently of routing/query parameters. Do not mask
// an entire network name instead of its API key for the dRPC REST layout.
const AUTH_QUERY_KEYS = new Set(['dkey', 'api_key', 'api-key', 'apikey', 'key', 'token', 'access_token']);

export function extractRpcUrlSecrets(value: string): string[] {
  try {
    const url = new URL(value);
    const segments = url.pathname.split('/').filter(Boolean);
    const isDrpc = /(^|\.)drpc\.(org|live)$/i.test(url.hostname);
    const pathKey =
      isDrpc && segments[0] === 'rest' && segments.length >= 3
        ? segments[1]
        : segments[segments.length - 1];

    const credentials = [pathKey, url.username, url.password];
    url.searchParams.forEach((parameter, name) => {
      if (AUTH_QUERY_KEYS.has(name.toLowerCase())) credentials.push(parameter);
    });

    const secrets = new Set<string>();
    for (const credential of credentials) {
      if (!credential) continue;
      secrets.add(credential);
      try {
        secrets.add(decodeURIComponent(credential));
      } catch {
        // Preserve the encoded form even if the percent encoding is invalid.
      }
    }
    return [...secrets];
  } catch {
    // Invalid URLs still need masking in configuration errors.
    return value ? [value] : [];
  }
}
