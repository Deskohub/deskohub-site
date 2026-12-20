/**
 * A fresh plain copy of an object's own fields when the object is plain and
 * every own property is an enumerable string-keyed data field. Reads each
 * descriptor once and never runs a getter. Leaves field values as they are.
 */
export const ownDataFields = <Value extends object>(value: Value) => {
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
