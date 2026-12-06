/** A Harness call is not an upstream provider attempt or a billing receipt. */
export function modelAttemptLabel(event: {
  attempt?: unknown;
  phase?: unknown;
  outcome?: unknown;
  usage_status?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
}): string {
  const number = event.attempt === 1 || event.attempt === 2 ? ` ${event.attempt}` : "";
  const prefix = `Harness model call${number}`;
  const phase = event.phase === "pre_dispatch_retry" ? " · connection retry"
    : event.phase === "format_correction" ? " · response correction"
    : "";
  if (event.outcome === "failed" && event.usage_status === "not_dispatched") {
    return `${prefix}${phase} · not sent to runtime`;
  }
  if (event.outcome === "response_received" && event.usage_status === "reported"
      && validCount(event.input_tokens, 1) && validCount(event.output_tokens, 0)) {
    return `${prefix}${phase} · reported: ${event.input_tokens.toLocaleString()} input, ${event.output_tokens.toLocaleString()} output tokens`;
  }
  return `${prefix}${phase} · usage unknown`;
}

function validCount(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}
