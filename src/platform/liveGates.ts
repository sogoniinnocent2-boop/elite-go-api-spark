/**
 * Live card / PayShap charging is a server constant.
 * Request bodies, query strings, and environment variables cannot turn it on.
 * Changing this value is a reviewed code change, not a runtime switch.
 */
export const LIVE_CHARGING_ENABLED = false as const;
