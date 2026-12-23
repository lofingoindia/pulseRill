export function openQualificationStream(
  url: string,
  headers: Record<string, string>,
  onEvent: (event: string) => void,
  onFailure: (phase: string, code: string) => void,
  deadlineMs?: number,
): Promise<{ controller: AbortController; done: Promise<void> }>;
