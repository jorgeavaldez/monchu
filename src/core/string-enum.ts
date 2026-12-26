import { Type, type TUnsafe } from "typebox";

/**
 * A string enum as `{ type: "string", enum }`, which every provider accepts (Google refuses `anyOf` of constants): pi-ai's
 * `StringEnum` before it moved to pi-schema, kept in TypeBox so Monchu's tool schemas stay byte for byte as they were.
 */
export function StringEnum<const T extends readonly string[]>(
  values: T,
  options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>({
    type: "string",
    enum: values,
    ...(options?.description ? { description: options.description } : {}),
    ...(options?.default ? { default: options.default } : {}),
  });
}
