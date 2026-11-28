/** URL-safe compact representation of the UUID; it shortens public links but is not an access token. */
export function encodeJobRef(uuid: string): string {
  const hex = uuid.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new TypeError('ID de vaga inválido.');
  return Buffer.from(hex, 'hex').toString('base64url');
}

export function shortJobPath(uuid: string): string {
  return `/v/${encodeJobRef(uuid)}`;
}
