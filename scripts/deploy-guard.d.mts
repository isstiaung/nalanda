// Types for scripts/deploy-guard.mjs, so test/deploy-config.spec.ts holds it to its answers under `tsc --noEmit`.
export type RemoteRefs = { main: string; tags: Record<string, string> };
export type CheckResult = 'passed' | 'failed' | 'running' | 'missing';
export function repositoryOf(remoteUrl: string | undefined): string;
export function remoteRefs(listed: string): RemoteRefs;
export function checkResult(answer: unknown): CheckResult;
export function settledCheck(own: CheckResult, merged: CheckResult | undefined): CheckResult;
export function publishable(head: string, refs: RemoteRefs): string;
export function deployProblem(state: { changes: string; head: string; refs: RemoteRefs; check: CheckResult }): string;
