/**
 * Shared filesystem locations. CCMR_HOME overrides the default ~/.ccmr
 * (also handy for test isolation).
 */
export declare function ccmrHome(): string;
/** Where an auto-started (detached) gateway writes its output. */
export declare function gatewayLogFile(): string;
/** Per-request usage journal written by every started gateway (see usage-log.ts). */
export declare function usageLogFile(): string;
//# sourceMappingURL=paths.d.ts.map