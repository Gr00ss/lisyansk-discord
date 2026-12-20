import { createHash, randomBytes } from 'node:crypto';

export const PLAYER_ROLE = '1489635528491012137';
export const FORUM_ID = '1506696867143221348';
export const STAFF_LOG_CHANNEL_ID = '1584183107119095960';
export const STAFF_ROLES = ['1485028598388621332', '1543292254180085841'];
export const RELEASE_URL = 'https://github.com/Gr00ss/lisyansk-launcher/releases/latest';
export const DAY = 86_400_000;

export class InputError extends Error {}

export function playerName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_]{3,16}$/.test(value)) {
    throw new InputError('Ник Minecraft должен содержать 3–16 латинских букв, цифр или подчёркиваний.');
  }
  return value;
}

export function uuid(value) {
  if (typeof value !== 'string' ||
      !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) {
    throw new InputError('Некорректный UUID.');
  }
  const raw = value.replaceAll('-', '').toLowerCase();
  return [raw.slice(0, 8), raw.slice(8, 12), raw.slice(12, 16), raw.slice(16, 20), raw.slice(20)].join('-');
}

export function offlinePlayerUuid(name) {
  // Match Java UUID.nameUUIDFromBytes for Minecraft's case-sensitive OfflinePlayer name.
  const bytes = createHash('md5').update(`OfflinePlayer:${playerName(name)}`, 'utf8').digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x30;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return uuid(bytes.toString('hex'));
}

export function password() {
  return randomBytes(32).toString('base64url');
}

export function isStaff(member) {
  return operatorLevel(member) > 0;
}

export function operatorLevel(member) {
  if (member?.roles.cache.has(STAFF_ROLES[1])) return 4;
  return member?.roles.cache.has(STAFF_ROLES[0]) ? 2 : 0;
}
