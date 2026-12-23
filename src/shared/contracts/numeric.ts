import { z } from "zod";

// ============================================================================
// Numeric Validation Primitives
// ============================================================================
export const finiteNumber = z.number().refine(Number.isFinite, { message: "Number must be finite" });

export const nullableFiniteNumber = z.number().nullable().refine(val => val === null || Number.isFinite(val), { message: "Number must be finite" });
