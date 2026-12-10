/**
 * Express server for Claude Code Model Router
 */
import { ConfigManager } from './config.js';
import { UsageLog } from './usage-log.js';
export interface CreateServerOptions {
    instanceId?: string;
    /** Per-request usage journal. Started gateways pass one; embedded and test servers don't. */
    usageLog?: UsageLog;
}
export declare function createServer(configManager: ConfigManager, options?: CreateServerOptions): import("express-serve-static-core").Express;
export interface StartServerOptions {
    /** Explicit escape hatch for trusted isolated networks. */
    allowInsecureNetwork?: boolean;
}
export declare function startServer(configManager: ConfigManager, options?: StartServerOptions): void;
//# sourceMappingURL=server.d.ts.map