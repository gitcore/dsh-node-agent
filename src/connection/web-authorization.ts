/** Private credential report. Do not route through payloads, UI status, or log buffers. */
export interface WebConnection {
  authenticatedUrl(baseUrl: string): string;
}

export interface AuthorizationHub {
  invoke(method: string, ...args: unknown[]): Promise<unknown>;
}

export function readWebLaunchToken(connection: WebConnection): string {
  const url = new URL(connection.authenticatedUrl("http://127.0.0.1"));
  const tokens = url.searchParams.getAll("token");
  const token = tokens[0];
  if (tokens.length !== 1 || !token || !/^[A-Za-z0-9_-]{16,512}$/.test(token)) {
    throw new Error("DSH did not provide a valid web launch credential.");
  }
  return token;
}

export async function reportWebAuthorization(hub: AuthorizationHub, hubUrl: string, readToken: () => string): Promise<void> {
  const url = new URL(hubUrl);
  // Docker Desktop's host alias is the local development Web App, not a LAN allowlist.
  const localHost = ["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && localHost)) {
    throw new Error("Web authorization requires an HTTPS Hub (HTTP is allowed only on loopback or host.docker.internal).");
  }
  await hub.invoke("reportWebAuthorization", readToken());
}
