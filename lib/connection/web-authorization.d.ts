/** Private credential report. Do not route through payloads, UI status, or log buffers. */
export interface WebConnection {
    authenticatedUrl(baseUrl: string): string;
}
export interface AuthorizationHub {
    invoke(method: string, ...args: unknown[]): Promise<unknown>;
}
export declare function readWebLaunchToken(connection: WebConnection): string;
export declare function reportWebAuthorization(hub: AuthorizationHub, hubUrl: string, readToken: () => string): Promise<void>;
