/**
 * The JSON-Schema subset of the halugraph MCP tools' `inputSchema`s and its checker (spec §6.5: bad
 * arguments → JSON-RPC error -32602, with a message the agent can act on).
 *
 * Supported: an object of named properties (`required`, `additionalProperties: false`); property types
 * string (`minLength` — a blank string counts as empty —, `enum`), number / integer (`minimum`,
 * `maximum`), boolean, array of strings (`minItems`, items with `minLength`), array of objects (each item is only checked
 * to be an object: what is in it is the tool's business, whose errors say more). `null` for an optional
 * argument means "not given". Only own properties are looked at (`__proto__` is an unknown argument).
 */
import { getOwn } from '../../shared/util';

export interface StringSchema {
  type: 'string';
  description?: string;
  minLength?: number;
  enum?: readonly string[];
}
export interface NumberSchema {
  type: 'number' | 'integer';
  description?: string;
  minimum?: number;
  maximum?: number;
}
export interface BooleanSchema {
  type: 'boolean';
  description?: string;
}
/** An item of a list whose fields the tool checks itself. */
export interface AnyObjectSchema {
  type: 'object';
}
export interface ArraySchema {
  type: 'array';
  description?: string;
  items: StringSchema | AnyObjectSchema;
  minItems?: number;
}
export type PropertySchema = StringSchema | NumberSchema | BooleanSchema | ArraySchema;

export interface ObjectSchema {
  type: 'object';
  properties: Record<string, PropertySchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : 'a number';
  if (typeof value === 'object') return 'an object';
  return `a ${typeof value}`;
}

function checkString(s: StringSchema, value: unknown, field: string): string | null {
  if (typeof value !== 'string') return `"${field}" must be a string (got ${describe(value)})`;
  if (s.minLength !== undefined && s.minLength > 0 && value.trim().length < s.minLength) return `"${field}" must not be empty`;
  if (s.enum && !s.enum.includes(value)) return `"${field}" must be one of: ${s.enum.join(', ')} (got ${JSON.stringify(value)})`;
  return null;
}

function checkItem(s: ArraySchema['items'], value: unknown, field: string): string | null {
  if (s.type === 'string') return checkString(s, value, field);
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? null : `"${field}" must be an object (got ${describe(value)})`;
}

function checkValue(s: PropertySchema, value: unknown, field: string): string | null {
  switch (s.type) {
    case 'string':
      return checkString(s, value, field);
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `"${field}" must be a number (got ${describe(value)})`;
      if (s.type === 'integer' && !Number.isInteger(value)) return `"${field}" must be a whole number (got ${value})`;
      if (s.minimum !== undefined && value < s.minimum) return `"${field}" must be at least ${s.minimum} (got ${value})`;
      if (s.maximum !== undefined && value > s.maximum) return `"${field}" must be at most ${s.maximum} (got ${value})`;
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : `"${field}" must be true or false (got ${describe(value)})`;
    case 'array': {
      if (!Array.isArray(value)) return `"${field}" must be a list (got ${describe(value)})`;
      if (s.minItems !== undefined && value.length < s.minItems) return `"${field}" must have at least ${s.minItems} item${s.minItems === 1 ? '' : 's'}`;
      for (let i = 0; i < value.length; i++) {
        const problem = checkItem(s.items, value[i], `${field}[${i}]`);
        if (problem) return problem;
      }
      return null;
    }
  }
}

/** Why `args` does not fit `schema`, or null when it does. `undefined` args count as `{}`. */
export function checkArguments(schema: ObjectSchema, args: unknown): string | null {
  const given = args === undefined ? {} : args;
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return 'arguments must be an object';
  const record = given as Record<string, unknown>;
  for (const key of schema.required ?? []) {
    const v = getOwn(record, key);
    if (v === undefined || v === null) return `missing required argument "${key}"`;
  }
  const names = Object.keys(schema.properties);
  for (const key of Object.keys(record)) {
    const prop = getOwn(schema.properties, key);
    if (!prop) {
      if (schema.additionalProperties === false) return `unknown argument "${key}" (allowed: ${names.join(', ') || 'none'})`;
      continue;
    }
    const value = record[key];
    if (value === null || value === undefined) continue;
    const problem = checkValue(prop, value, key);
    if (problem) return problem;
  }
  return null;
}
