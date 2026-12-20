// CRC-32C (Castagnoli), the checksum Google Cloud uses for object and secret
// payload integrity. Node's `zlib.crc32` is the IEEE polynomial, not this one.
const table = (() => {
  const entries = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? (value >>> 1) ^ 0x82f63b78 : value >>> 1;
    }
    entries[index] = value >>> 0;
  }
  return entries;
})();

/**
 * The CRC-32C of `bytes` as an unsigned 32-bit integer.
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export const crc32c = (bytes) => {
  let value = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    value = table[(value ^ bytes[index]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
};
