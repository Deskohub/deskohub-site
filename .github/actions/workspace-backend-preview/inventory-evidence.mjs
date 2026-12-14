export const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const isString = (value) => typeof value === "string" && value.length > 0;

export const unknown = (reason) => ({ state: "unknown", reason });
export const absent = () => ({ state: "absent" });
export const present = (value) => ({ state: "present", value });

/** A fixed-reason failure. Its message never reaches the evidence. */
export class Unknown extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
export const fail = (reason) => {
  throw new Unknown(reason);
};

export const digestPattern = /^sha256:[0-9a-f]{64}$/;
export const accessTokenPattern = /^[A-Za-z0-9._~+/=-]{1,4096}$/;
