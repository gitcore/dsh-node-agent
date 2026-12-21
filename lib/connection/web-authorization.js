import { isIP } from "node:net";
export function readWebLaunchToken(entries) {
    for (const entry of entries) {
        let url;
        try {
            url = new URL(entry.url);
        }
        catch {
            continue;
        }
        const tokens = url.searchParams.getAll("token");
        const token = tokens[0];
        if (tokens.length === 1 && token && /^[A-Za-z0-9_-]{16,512}$/.test(token))
            return token;
    }
    throw new Error("DSH did not provide a valid web launch credential.");
}
export async function reportWebAuthorization(hub, hubUrl, readToken) {
    const url = new URL(hubUrl);
    const hostname = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isIP(hostname) !== 0)) {
        throw new Error("Web authorization requires an HTTP or HTTPS Hub; domain names require HTTPS (HTTP is allowed only for IP addresses).");
    }
    await hub.invoke("reportWebAuthorization", readToken());
}
