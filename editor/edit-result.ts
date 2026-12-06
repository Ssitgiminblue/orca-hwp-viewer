import { isDistributionErrorMessage } from './cursor-utils';
import { parseJsonSafe } from './engine';

export type DistributionBlockedHandler = () => void;
interface EditResult {
  ok?: boolean;
  error?: string;
}

/** Reads an engine edit result and reports read-only failures through the UI callback. */
export function runEditCallWithResult<T extends object>(
  fn: () => string,
  onDistributionBlocked: DistributionBlockedHandler,
  allowMissingStatus = false
): (EditResult & T) | null {
  let result: (EditResult & T) | null;
  try {
    result = parseJsonSafe(fn(), allowMissingStatus ? ({} as EditResult & T) : null);
  } catch (error) {
    if (isDistributionErrorMessage(error)) onDistributionBlocked();
    return null;
  }
  if (result && (result.ok === true || (allowMissingStatus && result.ok !== false))) return result;
  if (isDistributionErrorMessage(result?.error)) onDistributionBlocked();
  return null;
}

export function runEditCall(
  fn: () => string,
  onDistributionBlocked: DistributionBlockedHandler
): boolean {
  return runEditCallWithResult(fn, onDistributionBlocked, true) !== null;
}
