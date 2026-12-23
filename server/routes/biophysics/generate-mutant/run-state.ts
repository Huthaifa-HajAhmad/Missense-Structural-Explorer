import { type DeferredThermoGate } from "../../../services/infra/foldx-job-registry.ts";

/**
 * ThermoMPNN's answer for one request. The background submission writes it after the reply may
 * already have been sent, so every step reads and writes this one object.
 */
export interface ThermoState {
  status: "pending" | "done" | "unavailable" | "error" | "busy" | null;
  error: string | null;
  val: number | null;
}

/** What one `/generate-mutant` request changes as it goes, and what its clean-up reads. */
export interface RunState {
  isCacheHit: boolean;
  isExistingActiveJob: boolean;
  thermoGate: { current: DeferredThermoGate | null };
  thermo: ThermoState;
}

export function newRunState(): RunState {
  return {
    isCacheHit: false,
    isExistingActiveJob: false,
    thermoGate: { current: null },
    thermo: { status: null, error: null, val: null },
  };
}
