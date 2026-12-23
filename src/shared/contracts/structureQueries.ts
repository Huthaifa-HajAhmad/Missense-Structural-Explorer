import { z } from "zod";
import { STRUCTURE_RESOLUTION_SOURCES, type StructureResolutionSource } from "../structureRefs";

// ============================================================================
// 5. Nearest Residues Contract
// ============================================================================
export const nearestResiduesRequestSchema = z.object({
  pdbText: z.string().optional(),
  pdbRef: z.string().optional(),
  uniprotId: z.string().optional(),
  targetIndex: z.number(),
  distanceThreshold: z.number().positive().optional(),
  targetChain: z.string().optional()
}).refine(data => Boolean(data.pdbText || data.pdbRef || data.uniprotId), {
  message: "Either pdbText, pdbRef, or uniprotId must be provided."
});

export const nearestResidueItemSchema = z.object({
  index: z.number(),
  name: z.string(),
  distance: z.number(),
  properties: z.string(),
  role: z.string(),
  classBadge: z.string()
});

/**
 * Which exact structure a pocket/nearest computation ran on.
 *
 * Optional everywhere, so a payload cached before the field existed still parses. When present it is
 * provenance, not decoration: `resolvedFrom: "structureRef"` means the coordinates came from the
 * exact bytes this server returned for that reference, whereas `"uniprot-resolver"` means the legacy
 * accession ladder chose the template — which can differ from the structure on screen.
 */
export const structureResolutionEchoSchema = z.object({
  resolvedFrom: z.enum(STRUCTURE_RESOLUTION_SOURCES as unknown as [StructureResolutionSource, ...StructureResolutionSource[]]),
  structureRef: z.string().optional(),
  source: z.string().optional(),
  pdbId: z.string().optional(),
  chainId: z.string().optional(),
  /** The caller's text won over a resolvable reference because the two disagreed. */
  refTextMismatch: z.boolean().optional()
});

export const nearestResiduesResponseSchema = z.object({
  residues: z.array(nearestResidueItemSchema),
  source: z.string(),
  structureResolution: structureResolutionEchoSchema.optional()
});

export type NearestResiduesRequest = z.infer<typeof nearestResiduesRequestSchema>;

export type NearestResiduesResponse = z.infer<typeof nearestResiduesResponseSchema>;

// ============================================================================
// 6. Pocket Finder / Pocket Detect Contract
// ============================================================================
export const pocketFinderRequestSchema = z.object({
  pdbText: z.string(),
  mutIndex: z.number(),
  targetChain: z.string().optional()
});

export const pocketResidueSchema = z.object({
  index: z.number(),
  chain: z.string(),
  name: z.string(),
  distance: z.number(),
  score: z.number(),
  role: z.string(),
  type: z.string()
});

export const pocketFinderResponseSchema = z.object({
  pocketResidues: z.array(pocketResidueSchema),
  pocketScore: z.number(),
  pocketVolume: z.number(),
  likelyCofactor: z.string(),
  status: z.enum(["success", "fallback", "none_detected", "unavailable"]).catch("unavailable"),
  pocketDistance: z.number().nullable().optional(),
  /**
   * Distance to P2Rank's own cavity centre (`center_x/y/z`), which the client
   * prefers over `pocketDistance` — the latter is measured to the centroid of the
   * pocket's residues and grows with pocket size. Absent for fpocket results and
   * for payloads cached before the field existed.
   */
  cavityCentreDistance: z.number().nullable().optional(),
  sasPoints: z.number().optional(),
  surfaceAtoms: z.number().optional(),
  /**
   * Where the ambiguous numbers came from. `pocketScore` may be a calibrated
   * probability or a rescaled raw score, and `pocketVolume` a measured volume or
   * nothing at all; the client refuses to print a unit or a probability label it
   * cannot vouch for. Absent means unverified, never assumed.
   */
  provenance: z
    .object({
      engine: z.enum(["p2rank", "fpocket"]).optional(),
      scoreSource: z.enum(["probability", "rescaled_raw_score", "unavailable"]).optional(),
      volumeSource: z.enum(["measured", "unavailable", "scaled_surface_points"]).optional(),
      /** P2Rank model profile; its probabilities are calibrated per profile. */
      profile: z.string().optional()
    })
    .optional(),
  /**
   * Which exact structure the pocket was detected on. The queued response carries it (the job result
   * is produced by the worker, which only sees the text); optional so older payloads still parse.
   */
  structureResolution: structureResolutionEchoSchema.optional()
});

export type PocketFinderRequest = z.infer<typeof pocketFinderRequestSchema>;

export type PocketFinderResponse = z.infer<typeof pocketFinderResponseSchema>;
