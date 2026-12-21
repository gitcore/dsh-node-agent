/** Private credential report. Do not route through payloads, UI status, or log buffers. */
export interface WebAuthorizationEntry {
    readonly url: string;
}
export interface AuthorizationHub {
    invoke(method: string, ...args: unknown[]): Promise<unknown>;
}
export declare function readWebLaunchToken(entries: readonly WebAuthorizationEntry[]): string;
export declare function reportWebAuthorization(hub: AuthorizationHub, hubUrl: string, readToken: () => string): Promise<void>;
