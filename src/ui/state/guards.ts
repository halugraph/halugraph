/**
 * Runtime shape checks for server responses the store cannot survive when malformed (a server bug
 * or a proxy answering 200 with the wrong JSON would otherwise crash loading and leave the UI stuck).
 */
import type { AllResponse } from '../../shared/api';
import type { AttoListResponse } from '../../shared/atto/contract';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** True when `value` has the structure of GET /api/all (hlg object, graph docs with node arrays, node types). */
export function isAllResponse(value: unknown): value is AllResponse {
  if (!isRecord(value) || !isRecord(value.hlg) || !isRecord(value.graphs) || !isRecord(value.nodes)) return false;
  for (const entry of Object.values(value.graphs)) {
    if (!isRecord(entry) || !isRecord(entry.graph) || !Array.isArray(entry.graph.nodes)) return false;
  }
  for (const entry of Object.values(value.nodes)) {
    if (!isRecord(entry) || !isRecord(entry.nodeType)) return false;
  }
  return true;
}

/** True when `value` has the structure of GET /api/atto. */
export function isAttoList(value: unknown): value is AttoListResponse {
  return isRecord(value) && typeof value.left === 'number' && Array.isArray(value.files) && value.files.every((f) => isRecord(f) && typeof f.name === 'string' && typeof f.version === 'string');
}
