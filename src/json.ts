/**
 * Small readers for untyped JSON (HTTP bodies, `gh --json` output). Each one checks the type it is
 * asked for and throws a ShapeError that says where the data went wrong, so the clients can turn
 * it into their own typed error. No `any`, no casts.
 */
export type JsonObject = Readonly<Record<string, unknown>>;

export class ShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShapeError";
  }
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown, where: string): JsonObject {
  if (isRecord(value)) return value;
  throw new ShapeError(`${where} must be an object`);
}

export function asArray(value: unknown, where: string): unknown[] {
  if (Array.isArray(value)) return value;
  throw new ShapeError(`${where} must be an array`);
}

export function str(object: JsonObject, key: string, where: string): string {
  const value = object[key];
  if (typeof value === "string") return value;
  throw new ShapeError(`${where}.${key} must be a string`);
}

/** `undefined` and `null` both read as absent; any other non-string is an error. */
export function optStr(object: JsonObject, key: string, where: string): string | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  return str(object, key, where);
}

export function num(object: JsonObject, key: string, where: string): number {
  const value = object[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new ShapeError(`${where}.${key} must be a number`);
}

export function optNum(object: JsonObject, key: string, where: string): number | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  return num(object, key, where);
}

export function bool(object: JsonObject, key: string, where: string): boolean {
  const value = object[key];
  if (typeof value === "boolean") return value;
  throw new ShapeError(`${where}.${key} must be a boolean`);
}

/** The array under `key`, each item checked as an object, mapped through `read`. */
export function mapRecords<T>(
  object: JsonObject,
  key: string,
  where: string,
  read: (item: JsonObject, where: string) => T,
): T[] {
  return asArray(object[key], `${where}.${key}`).map((item, index) => {
    const here = `${where}.${key}[${index}]`;
    return read(asRecord(item, here), here);
  });
}
