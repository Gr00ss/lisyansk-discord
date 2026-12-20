import { Rcon } from 'rcon-client';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { playerName, uuid } from './identity.js';

export class Minecraft {
  constructor({ label, path, host, port, password, operatorSync }) {
    this.label = label;
    this.path = path;
    this.options = { host, port, password, timeout: 5000 };
    this.operatorSync = operatorSync;
    this.availabilityError = null;
  }

  async withRcon(operation) {
    const rcon = await Rcon.connect(this.options);
    rcon.on('error', () => {});
    try {
      return await operation(rcon);
    } finally {
      rcon.end().catch(() => {});
    }
  }

  send(command) {
    return this.withRcon(rcon => rcon.send(command));
  }

  command(verb, name) {
    return this.send(`${verb} ${playerName(name)}`);
  }

  async checkOperators() {
    if (this.operatorSync && (await this.send('lisyanskop ping')).trim() !== 'LISYANSK_OP 1') {
      throw new Error(`${this.label}: установите серверный мод Lisyansk Operator Sync.`);
    }
  }

  async probe() {
    try {
      if (this.operatorSync) await this.checkOperators();
      else await this.withRcon(rcon => rcon.ping());
      await this.checkConfiguration();
      await this.whitelist();
      this.availabilityError = null;
    } catch (error) {
      this.availabilityError = error;
      throw error;
    }
  }

  async setOperator(link, level) {
    if (this.availabilityError) throw this.availabilityError;
    if (![0, 2, 4].includes(level)) throw new Error('Недопустимый уровень оператора.');
    if (level > 0) await this.checkConfiguration();
    const id = uuid(link.player_uuid);
    const response = await this.send(`lisyanskop ${id} ${level} ${playerName(link.name)}`);
    if (response.trim() !== `LISYANSK_OP ${id} ${level}`) {
      throw new Error(`${this.label}: сервер не подтвердил изменение OP по UUID.`);
    }
    const operator = (await this.profiles('ops.json')).find(row => row.uuid === id);
    if (level === 0 ? operator : operator?.level !== level) {
      throw new Error(`${this.label}: изменение OP не подтверждено в ops.json.`);
    }
  }

  async profiles(file) {
    let rows;
    try {
      rows = JSON.parse((await readFile(join(this.path, file), 'utf8')).replace(/^\uFEFF/, ''));
    } catch {
      throw new Error(`${this.label}: файл ${file} недоступен.`);
    }
    if (!Array.isArray(rows)) throw new Error(`${this.label}: неожиданный формат ${file}.`);
    return rows.map(row => ({ uuid: uuid(row.uuid), name: row.name, level: row.level }));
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
    if (this.availabilityError) throw this.availabilityError;
    await this.checkConfiguration();
    const before = await this.whitelist();
    const entry = before.find(row => row.uuid === link.player_uuid);
    if (wanted) {
      if (entry) return;
      await auth.verify(link.name, link.player_uuid);
    } else {
      if ((await this.profiles('ops.json')).some(row => row.uuid === link.player_uuid)) {
        throw new Error(`${this.label}: снимите OP с отзываемого профиля.`);
      }
      if (!entry) return;
    }
    if ((await this.send('lisyanskwhitelist ping')).trim() === 'LISYANSK_WHITELIST 1') {
      const id = uuid(link.player_uuid);
      const name = playerName(wanted ? link.name : entry.name);
      const response = await this.send(`lisyanskwhitelist ${id} ${wanted} ${name}`);
      if (response.trim() !== `LISYANSK_WHITELIST ${id} ${wanted}` ||
          (await this.whitelist()).some(row => row.uuid === id) !== wanted) {
        throw new Error(`${this.label}: изменение whitelist по UUID не подтверждено.`);
      }
      return;
    }
    if (wanted) {
      await this.command('whitelist add', link.name);
    } else {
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
