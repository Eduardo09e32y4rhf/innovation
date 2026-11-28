const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Compacta um UUID (36 caracteres) para uma referência opaca de 22 caracteres. */
export function encodeJobRef(uuid: string): string {
  const hex = uuid.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new TypeError('ID de vaga inválido.');

  const bytes = Array.from({ length: 16 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
  let encoded = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const block = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    encoded += BASE64URL[(block >>> 18) & 63] + BASE64URL[(block >>> 12) & 63];
    if (second !== undefined) encoded += BASE64URL[(block >>> 6) & 63];
    if (third !== undefined) encoded += BASE64URL[block & 63];
  }
  return encoded;
}

export function decodeJobRef(ref: string): string | null {
  if (!/^[A-Za-z0-9_-]{22}$/.test(ref)) return null;
  const bytes: number[] = [];
  for (let index = 0; index < ref.length; index += 4) {
    const chunk = ref.slice(index, index + 4);
    const values = [...chunk].map((char) => BASE64URL.indexOf(char));
    if (values.some((value) => value < 0)) return null;
    const block = ((values[0] ?? 0) << 18) | ((values[1] ?? 0) << 12) | ((values[2] ?? 0) << 6) | (values[3] ?? 0);
    bytes.push((block >>> 16) & 255);
    if (values.length > 2) bytes.push((block >>> 8) & 255);
    if (values.length > 3) bytes.push(block & 255);
  }
  if (bytes.length !== 16) return null;

  const hex = bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return encodeJobRef(uuid) === ref ? uuid : null;
}

export function shortJobPath(uuid: string): string {
  return `/v/${encodeJobRef(uuid)}`;
}
