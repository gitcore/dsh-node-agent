import type { Context } from "@deepseek-ai/cordis";
export declare const name = "dsh-node-agent";
/** Required catalog/execution services must be active before the first connection/report. */
export declare const inject: string[];
export declare function apply(ctx: Context): void;
