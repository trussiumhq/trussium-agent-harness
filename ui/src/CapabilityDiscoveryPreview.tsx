/** Standalone rendering boundary for a future, explicitly scoped discovery sample.
 * This module does not fetch, select runtimes, or send capability requests. */
export interface CapabilityDiscoveryScope {
  /** Opaque identity for the selected workspace and resolved runtime configuration.
   * A presentation label (e.g. "Local") or a raw runtime URL is not a scope key. */
  readonly targetKey: string;
  /** Advance on selection/config changes or a new discovery attempt. */
  readonly revision: number;
}

export type CapabilityDiscoverySample =
  | { readonly scope: CapabilityDiscoveryScope; readonly kind: "received"; readonly payload: unknown }
  | { readonly scope: CapabilityDiscoveryScope; readonly kind: "unavailable" };

type CapabilityContract = {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly supportsStreaming?: boolean;
};

type CapabilityDiscoveryView =
  | { readonly kind: "configured"; readonly contracts: readonly CapabilityContract[] }
  | { readonly kind: "empty" }
  | { readonly kind: "unavailable" };

const UNAVAILABLE = { kind: "unavailable" } as const;
// Bound presentation work without presenting a truncated list as a complete catalog.
const MAX_CONTRACTS = 128;
const MAX_DESCRIPTION_LENGTH = 160;
const NAME = /^[a-z][a-z0-9_.-]{0,63}$/u;
const VERSION = /^[a-z0-9][a-z0-9._-]{0,31}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function readContract(input: unknown): CapabilityContract | null {
  if (!isRecord(input)) return null;
  const { name, version, description, supports_streaming: supportsStreaming } = input;
  if (typeof name !== "string" || !NAME.test(name) || name.trim() !== name) return null;
  if (version !== undefined && (typeof version !== "string" || !VERSION.test(version) || version.trim() !== version)) return null;
  if (description !== undefined && (
    typeof description !== "string" || !description || description.length > MAX_DESCRIPTION_LENGTH * 2 ||
    [...description].length > MAX_DESCRIPTION_LENGTH || description.trim() !== description || CONTROL.test(description)
  )) return null;
  if (supportsStreaming !== undefined && typeof supportsStreaming !== "boolean") return null;
  return { name, version, description, supportsStreaming };
}

/** Only accept a successful payload tagged with the exact current scope and
 * revision. Returning to the same target must not resurrect a stale response. */
export function presentCapabilityDiscovery(
  selection: CapabilityDiscoveryScope | null,
  sample: CapabilityDiscoverySample | null,
): CapabilityDiscoveryView {
  if (!selection || !sample || sample.kind !== "received" || !selection.targetKey ||
    !Number.isSafeInteger(selection.revision) || selection.revision < 0 ||
    selection.targetKey !== sample.scope.targetKey || selection.revision !== sample.scope.revision) {
    return UNAVAILABLE;
  }
  const { payload } = sample;
  if (!isRecord(payload) || !Array.isArray(payload.capabilities) ||
    payload.capabilities.length > MAX_CONTRACTS) return UNAVAILABLE;
  const contracts: CapabilityContract[] = [];
  const names = new Set<string>();
  for (const input of payload.capabilities) {
    const contract = readContract(input);
    // Fail closed rather than silently turning invalid data into a valid partial or empty list.
    if (!contract || names.has(contract.name)) return UNAVAILABLE;
    names.add(contract.name);
    contracts.push(contract);
  }
  return contracts.length ? { kind: "configured", contracts } : { kind: "empty" };
}

export function CapabilityDiscoveryPreview({
  selection,
  sample,
}: {
  readonly selection: CapabilityDiscoveryScope | null;
  readonly sample: CapabilityDiscoverySample | null;
}) {
  const view = presentCapabilityDiscovery(selection, sample);
  return (
    <section aria-label="Configured runtime contracts">
      <h3>Configured runtime contracts</h3>
      <p>Configuration metadata does not verify availability, health, or permission.</p>
      {view.kind === "unavailable" && <p>Capability metadata is unavailable for this selection.</p>}
      {view.kind === "empty" && <p>The selected runtime reported no configured contracts.</p>}
      {view.kind === "configured" && (
        <ol>
          {view.contracts.map(({ name, version, description, supportsStreaming }) => (
            <li key={name}>
              <strong>{name}</strong>
              {version !== undefined && <> · Contract version: {version}</>}
              {description !== undefined && <div>{description}</div>}
              {supportsStreaming !== undefined && <div>Contract streaming: {supportsStreaming ? "supported" : "not supported"}</div>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
