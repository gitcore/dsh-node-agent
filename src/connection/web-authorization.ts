import { isIP } from "node:net";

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
  const hostname = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isIP(hostname) !== 0)) {
    throw new Error("Web authorization requires an HTTP or HTTPS Hub; domain names require HTTPS (HTTP is allowed only for IP addresses).");
  }
  await hub.invoke("reportWebAuthorization", readToken());
}
