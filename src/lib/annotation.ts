import type { DesignAnswer, Stroke } from "./types";

export interface AnnotationPayload {
  participantId: string;
  imageId: string;
  strokes: Stroke[];
  designAnswer: DesignAnswer;
}

// Margen por debajo del límite efectivo de Netlify Functions cuando el
// cuerpo se codifica en base64.
export const MAX_ANNOTATION_BYTES = 4_000_000;

export function annotationFits(payload: AnnotationPayload): boolean {
  return new TextEncoder().encode(JSON.stringify(payload)).byteLength <= MAX_ANNOTATION_BYTES;
}
