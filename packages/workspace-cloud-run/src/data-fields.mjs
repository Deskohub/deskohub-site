/**
 * A fresh plain copy of an object's own fields when the object is plain and
 * every own property is an enumerable string-keyed data field. Reads each
 * descriptor once and never runs a getter. Leaves field values as they are.
 * @param {object} value
 */
export const ownDataFields = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(descriptors).length > 0) return undefined;
  const fields = Object.entries(descriptors);
  return fields.every(
    ([, descriptor]) =>
      descriptor.enumerable && Object.hasOwn(descriptor, "value")
  )
    ? Object.fromEntries(
        fields.map(([key, descriptor]) => [key, descriptor.value])
      )
    : undefined;
};

/**
 * Compare the enumerable keys of a data record with a known set of distinct names.
 * @param {object} value
 * @param {readonly string[]} keys
 */
export const hasExactKeys = (value, keys) =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

/**
 * A copy of `value`, only when it is a plain dense array of at most `limit`
 * enumerable data elements, each read once. Callers check the copied elements.
 * @param {unknown} value
 * @param {number} limit
 */
export const denseDataArray = (value, limit) => {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
  const keys = Reflect.ownKeys(value);
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (!Number.isSafeInteger(length) || length > limit || keys.length !== length + 1) return undefined;
  const copy = [];
  for (let index = 0; index < length; index++) {
    if (keys[index] !== String(index)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, keys[index]);
    if (!descriptor?.enumerable || !("value" in descriptor)) return undefined;
    copy.push(descriptor.value);
  }
  return copy;
};

/** @template T @param {T} value @returns {T} */
export const deepFreeze = (value) => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) deepFreeze(Reflect.get(value, key));
    Object.freeze(value);
  }
  return value;
};
