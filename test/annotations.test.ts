import assert from "node:assert/strict";
import { test } from "node:test";
import { annotationFits, MAX_ANNOTATION_BYTES, type AnnotationPayload } from "../src/lib/annotation";
import { ApiError, postAnnotation } from "../src/lib/api";
import { normalizeStrokes } from "../src/lib/strokes";
import type { Tool } from "../src/lib/types";

const storageUrl = "http://127.0.0.1:1";
process.env.SUPABASE_URL = storageUrl;
process.env.SUPABASE_SERVICE_ROLE_KEY = "synthetic-only";
const { default: handle } = await import("../netlify/functions/annotations");

const participantId = "00000000-0000-4000-8000-000000000001";
const imageId = "00000000-0000-4000-8000-000000000002";
const endpoint = "/.netlify/functions/annotations";

function stroke(tool: Tool, count: number) {
  return {
    tool,
    size: 0.065123,
    points: Array.from({ length: count }, (_, i) => ({
      x: (1001 + i % 8000) / 10000,
      y: (8001 - i % 7000) / 10000,
    })),
  };
}

function annotation(strokes = normalizeStrokes([stroke("brush", 2)])): AnnotationPayload {
  return { participantId, imageId, strokes, designAnswer: "no_determina" };
}

function request(body: string) {
  return new Request(`http://localhost${endpoint}`, { method: "POST", body });
}

test("conserva los trazos extensos de pincel y borrador y guarda una sola vez", async (t) => {
  const payload = annotation(normalizeStrokes([
    stroke("brush", 5001),
    stroke("eraser", 5001),
    ...Array.from({ length: 299 }, () => stroke("eraser", 2)),
  ]));
  assert.equal(payload.strokes.length, 301);
  assert.equal(payload.strokes[0].points.length, 5001);
  assert.equal(payload.strokes[1].points.length, 5001);
  assert.equal(annotationFits(payload), true);

  const saved = new Map<string, unknown>();
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    if (input === endpoint) return handle(request(init!.body as string));
    const url = new URL(input);
    assert.equal(url.origin, storageUrl);
    if (url.pathname === "/rest/v1/participants") {
      assert.equal(url.searchParams.get("id"), `eq.${participantId}`);
      return Response.json([{ id: participantId }]);
    }
    if (url.pathname === "/rest/v1/images") {
      assert.equal(url.searchParams.get("id"), `eq.${imageId}`);
      return Response.json([{ id: imageId }]);
    }
    assert.equal(url.pathname, "/rest/v1/annotations");
    assert.equal(init?.method, "POST");
    const row = JSON.parse(init!.body as string);
    const key = `${row.participant_id}/${row.image_id}`;
    if (saved.has(key)) return Response.json({ code: "23505" }, { status: 409 });
    saved.set(key, row);
    return new Response(null, { status: 201 });
  });

  await postAnnotation(payload);
  const retry = await handle(request(JSON.stringify({ ...payload, designAnswer: "no" })));
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { ok: true, duplicate: true });
  assert.deepEqual([...saved.values()], [{
    participant_id: participantId,
    image_id: imageId,
    strokes: payload.strokes,
    design_answer: payload.designAnswer,
  }]);
});

test("cliente y función aplican el mismo presupuesto de bytes", async (t) => {
  const point = { x: 0.1234, y: 0.5678 };
  const points = [point];
  const payload = annotation([{ tool: "brush", size: 0.2, points }]);
  const bytesPerPoint = JSON.stringify(point).length + 1;
  const extraPoints = Math.floor((MAX_ANNOTATION_BYTES - JSON.stringify(payload).length) / bytesPerPoint);
  payload.strokes[0].points = Array(extraPoints + 1).fill(point);
  assert.equal(annotationFits(payload), true);

  // La base sintética devuelve un participante ausente para demostrar que el
  // cuerpo que cabe pasa la validación y llega a la primera consulta.
  const lookup = t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = new URL(input);
    assert.equal(url.origin, storageUrl);
    assert.equal(url.pathname, "/rest/v1/participants");
    return Response.json([]);
  });
  const fittingBody = JSON.stringify(payload).padEnd(MAX_ANNOTATION_BYTES, " ");
  const fittingResponse = await handle(request(fittingBody));
  assert.equal(fittingResponse.status, 400);
  assert.deepEqual(await fittingResponse.json(), { error: "participante no registrado" });

  payload.strokes[0].points.push(point);
  assert.equal(annotationFits(payload), false);
  const oversizeResponse = await handle(request(fittingBody + " "));
  assert.equal(oversizeResponse.status, 413);
  assert.equal(lookup.mock.callCount(), 1);
});

test("un 400 de validación conserva el mensaje y nunca llega a almacenamiento", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    assert.equal(input, endpoint);
    return handle(request(init!.body as string));
  });

  const cases = [
    [annotation([stroke("eraser", 2)]), "Se requiere al menos un trazo de pincel"],
    [annotation([{ tool: "brush", size: 0, points: [] }]), "size debe estar entre 0 (exclusivo) y 1"],
    [annotation([{ tool: "brush", size: 0.2, points: [{ x: 2, y: 0 }] }]), "Coordenadas fuera del rango 0 a 1"],
    [{ ...annotation(), imageId: "inválido" }, "imageId inválido"],
  ] as const;
  for (const [payload, detail] of cases) {
    await assert.rejects(postAnnotation(payload), (error: unknown) => (
      error instanceof ApiError && error.status === 400 && error.message.endsWith(detail)
    ));
  }
  const malformed = await handle(request("{"));
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "JSON inválido" });
});
