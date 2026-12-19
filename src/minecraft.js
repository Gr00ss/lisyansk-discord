import { Rcon } from 'rcon-client';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { playerName, uuid } from './identity.js';
import { readJson } from './migration.js';

export class Minecraft {
  constructor({ label, path, host, port, password }) {
    this.label = label;
    this.path = path;
    this.options = { host, port, password, timeout: 5000 };
  }

  async command(verb, name) {
    const rcon = await Rcon.connect(this.options);
    rcon.on('error', () => {});
    try {
      return await rcon.send(`${verb} ${playerName(name)}`);
    } finally {
      rcon.end().catch(() => {});
    }
  }

  async profiles(file) {
    let rows;
    try {
      rows = await readJson(join(this.path, file));
    } catch {
      throw new Error(`${this.label}: файл ${file} недоступен.`);
    }
    if (!Array.isArray(rows)) throw new Error(`${this.label}: неожиданный формат ${file}.`);
    return rows.map(row => ({ uuid: uuid(row.uuid), name: row.name }));
  }

  whitelist() { return this.profiles('whitelist.json'); }

  async checkConfiguration() {
    let text;
    try {
      text = await readFile(join(this.path, 'server.properties'), 'utf8');
    } catch {
      throw new Error(`${this.label}: server.properties недоступен.`);
    }
    for (const key of ['online-mode', 'white-list', 'enforce-whitelist', 'enable-rcon']) {
      if (!new RegExp(`^${key}=true\\s*$`, 'm').test(text)) {
        throw new Error(`${this.label}: для синхронизации установите ${key}=true и перезапустите Minecraft.`);
      }
    }
  }

  async change(link, wanted, auth) {
    await this.checkConfiguration();
    const before = await this.whitelist();
    const entry = before.find(row => row.uuid === link.player_uuid);
    if (wanted) {
      if (entry) return;
      await auth.verify(link.name, link.player_uuid);
      await this.command('whitelist add', link.name);
    } else {
      if ((await this.profiles('ops.json')).some(row => row.uuid === link.player_uuid)) {
        throw new Error(`${this.label}: снимите OP с отзываемого профиля.`);
      }
      if (!entry) return;
      const matches = before.filter(row =>
        row.name?.toLowerCase() === entry.name?.toLowerCase());
      if (matches.length !== 1) throw new Error(`${this.label}: неоднозначное имя в whitelist.`);
      await this.command('whitelist remove', entry.name);
    }
    const after = await this.whitelist();
    const present = after.some(row => row.uuid === link.player_uuid);
    if (wanted && !present) {
      const unexpected = after.filter(row => row.name?.toLowerCase() === link.name.toLowerCase() &&
        !before.some(previous => previous.uuid === row.uuid));
      if (unexpected.length === 1) {
        await this.command('whitelist remove', unexpected[0].name);
        if ((await this.whitelist()).some(row => row.uuid === unexpected[0].uuid)) {
          throw new Error(`${this.label}: очистите ошибочную запись whitelist и проверьте кэш профилей.`);
        }
      }
    }
    if (present !== wanted) throw new Error(`${this.label}: изменение whitelist по UUID не подтверждено.`);
    if (!wanted) await this.command('kick', link.name);
  }
}
