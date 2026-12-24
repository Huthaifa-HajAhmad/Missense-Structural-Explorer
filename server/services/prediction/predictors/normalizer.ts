/**
 * Value parsing, coercion, and amino acid conversion utilities for predictor services.
 */
import { AMINO_ACID_3_TO_1 } from "../../../../src/shared/aminoAcids.ts";

export function safeParseFloat(val: any): number | null {
  if (val === undefined || val === null || val === "." || val === "") return null;
  const num = parseFloat(String(val));
  return isNaN(num) ? null : num;
}

export function safeParseInt(val: any): number | null {
  if (val === undefined || val === null || val === "." || val === "") return null;
  const num = parseInt(String(val), 10);
  return isNaN(num) ? null : num;
}

export function toSingleAa(aa: string): string {
  if (!aa) return "";
  return AMINO_ACID_3_TO_1[aa.toUpperCase()] || aa.toUpperCase();
}

export function getFirstOrVal(v: any): any {
  if (Array.isArray(v)) return v[0];
  if (typeof v === 'string' && v.includes(';')) return v.split(';')[0];
  return v;
}
