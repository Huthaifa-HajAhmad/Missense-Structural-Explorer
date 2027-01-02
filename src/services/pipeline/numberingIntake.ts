/** A typed protein notation needs a successful numbering check before residue-specific work. */
import type { NumberingProofResponse } from "../../shared/contracts";
import { sourceFailureOf } from "./runFailure";

export async function requestNumberingProof(
  apiClient: any,
  params: { gene: string; variant: string; uniprotId?: string; numberingBasis?: string },
  signal: AbortSignal,
  timeoutMs?: number,
  onProgress?: (message: string) => void
): Promise<NumberingProofResponse | null> {
  if (!params.gene || typeof apiClient?.getNumberingProof !== "function") return null;
  const body = {
    gene: params.gene,
    variant: params.variant,
    ...(params.uniprotId ? { uniprotId: params.uniprotId } : {}),
    ...(params.numberingBasis ? { numberingBasis: params.numberingBasis } : {})
  };
  const timer = setTimeout(() => onProgress?.("Checking residue numbering with UniProt?"), 3000);
  try {
    const answer: NumberingProofResponse = await apiClient.getNumberingProof(body, signal, timeoutMs);
    if (answer.residueProof === "unverified") {
      throw Object.assign(new Error("The residue could not be verified. Check the protein or transcript notation."), {
        status: 422, code: "UNVERIFIED_RESIDUE_NUMBERING",
      });
    }
    return answer;
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (signal.aborted || sourceFailureOf(error) || (status && status >= 400 && status < 500 && status !== 408 && status !== 429)) throw error;
    throw Object.assign(new Error("The app did not receive a usable numbering check. Try again.", { cause: error }), {
      code: "NUMBERING_CHECK_FAILED",
    });
  } finally {
    clearTimeout(timer);
    onProgress?.("");
  }
}
