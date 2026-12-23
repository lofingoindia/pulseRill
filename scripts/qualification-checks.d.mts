export type QualificationCheckResult = {
  name: string;
  passed: boolean;
  failure?: {
    code: string;
    actual?: number | boolean;
    expected?: number | boolean;
  };
};
export function collectQualificationChecks(
  checks: { name: string; run: () => unknown | Promise<unknown> }[],
  onResult?: (result: QualificationCheckResult) => unknown | Promise<unknown>,
): Promise<QualificationCheckResult[]>;
