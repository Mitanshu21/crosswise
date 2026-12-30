import type { Vendor } from "@crosswise/core";

/** The model declined the request. Not retried: the task should tell the person. */
export class ProviderRefusalError extends Error {
  override readonly name = "ProviderRefusalError";
  constructor(
    readonly vendor: Vendor,
    detail: string,
  ) {
    super(`${vendor} declined the request${detail ? `: ${detail}` : ""}`);
  }
}

/** The model stopped before finishing, for example at the output token limit. */
export class ProviderIncompleteError extends Error {
  override readonly name = "ProviderIncompleteError";
  constructor(
    readonly vendor: Vendor,
    readonly reason: string,
  ) {
    super(`${vendor} stopped before finishing: ${reason}`);
  }
}
