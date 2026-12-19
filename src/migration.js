import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { playerName, uuid, InputError } from './identity.js';

export async function readJson(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

export function buildMigration(whitelist, usercache, usernamecache) {
  if (!Array.isArray(whitelist) || !Array.isArray(usercache) ||
      !usernamecache || typeof usernamecache !== 'object' || Array.isArray(usernamecache)) {
    throw new Error('Неверный формат источников миграции.');
  }
  const profiles = new Map();
  const invalid = [];
  const sources = {
    whitelist,
    usercache,
    usernamecache: Object.entries(usernamecache).map(([id, name]) => ({ uuid: id, name })),
  };
  for (const [source, entries] of Object.entries(sources)) {
    for (const [index, entry] of entries.entries()) {
      let id;
      try {
        id = uuid(entry?.uuid);
        const name = playerName(entry?.name);
        const profile = profiles.get(id) ?? { uuid: id, name, aliases: [], sources: [] };
        if (!profile.aliases.includes(name)) profile.aliases.push(name);
        if (!profile.sources.includes(source)) profile.sources.push(source);
        profiles.set(id, profile);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        invalid.push({ source, index: index + 1, ...(id ? { uuid: id } : {}) });
      }
    }
  }
  return { profiles: [...profiles.values()], invalid };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const source = resolve(process.argv[2] ?? '.');
  const target = resolve(process.argv[3] ?? 'private/migration');
  if (source === target) throw new Error('Выберите отдельный каталог для результата миграции.');
  const files = await Promise.all(['whitelist', 'usercache', 'usernamecache'].map(name =>
    readJson(join(source, name + '.json'))));
  const { profiles, invalid } = buildMigration(...files);
  await mkdir(target, { recursive: true, mode: 0o700 });
  const write = (name, value) =>
    writeFile(join(target, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  await write('migration.json', { profiles, invalid });
  await write('whitelist.json', profiles.map(({ uuid, name }) => ({ uuid, name })));
  console.log(`Собрано профилей: ${profiles.length}. Записей для проверки: ${invalid.length}.`);
}
