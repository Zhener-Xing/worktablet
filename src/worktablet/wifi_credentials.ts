// WPA/WPA2 accepts either an 8–63 printable-ASCII passphrase or a 256-bit
// pre-shared key represented by exactly 64 hex digits. Do not trim secrets.
export function isRawWifiPsk(value: string): boolean { return /^[a-f\d]{64}$/i.test(value); }
export function isWifiCredential(value: unknown): value is string {
    return typeof value === 'string' && (value === '' || /^[\x20-\x7e]{8,63}$/.test(value) || isRawWifiPsk(value));
}
