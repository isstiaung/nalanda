// Types for scripts/deploy-addresses.mjs, so test/deploy-config.spec.ts holds it to its answers under `tsc --noEmit`.
export function devAddresses(envValue: string | undefined): { off: boolean; error?: undefined } | { error: string; off?: undefined };
export function withoutDevAddresses(source: string): string | null;
