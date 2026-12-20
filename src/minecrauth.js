import { playerName, uuid } from './identity.js';

export class Minecrauth {
  constructor({ baseUrl, adminPrefix, apiPrefix, yggdrasilPrefix, adminEmail, adminPassword, loginDomain, publicUrl }) {
    Object.assign(this, { baseUrl, adminPrefix, apiPrefix, yggdrasilPrefix, loginDomain, publicUrl });
    this.authorization = 'Basic ' + Buffer.from(`${adminEmail}:${adminPassword}`).toString('base64');
  }

  async request(method, path, body, { missing = false, authorization = this.authorization } = {}) {
    let response;
    try {
      response = await fetch(this.baseUrl + path, {
        method,
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
    } catch {
      throw new Error(`Minecrauth: соединение не удалось (${method}).`);
    }
    if (response.status === 404 && missing) return null;
    if (!response.ok) {
      const error = new Error(`Minecrauth: HTTP ${response.status} (${method}).`);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204 && method !== 'GET') return null;
    const result = await response.json();
    if (method === 'GET' && result === null) throw new Error('Minecrauth вернул пустой ответ на запрос данных.');
    return result;
  }

  userPath(id, suffix = '') {
    return this.adminPrefix + '/users/' + encodeURIComponent(id) + suffix;
  }

  users() { return this.request('GET', this.adminPrefix + '/users'); }
  user(id) { return this.request('GET', this.userPath(id), undefined, { missing: true }); }
  players(id) { return this.request('GET', this.userPath(id, '/players')); }

  async getOrCreateUser(discordId, name, knownId, secret) {
    if (knownId) return this.user(knownId);
    if (!secret) throw new Error('Пароль создаваемого аккаунта Minecrauth недоступен.');
    const email = `${playerName(name)}@${this.loginDomain}`;
    const users = await this.users();
    const existing = users.find(user => user.email.toLowerCase() === email.toLowerCase()) ??
      users.find(user => user.email.toLowerCase().startsWith(`discord-${discordId}@`));
    if (!existing) {
      return this.request('POST', this.adminPrefix + '/users', { email, password: secret, isAdmin: false });
    }

    // Retry an interrupted creation only after authenticating with its saved password.
    const authorization = 'Basic ' + Buffer.from(`${existing.email}:${secret}`).toString('base64');
    const own = await this.request('GET', this.apiPrefix + '/me', undefined, { authorization });
    if (own.id !== existing.id || own.is_admin || own.blocked) {
      throw new Error('Владелец временной учётной записи Minecrauth не подтверждён.');
    }
    if (existing.email === email) return existing;
    return this.request('PUT', this.apiPrefix + '/me/email', { email }, { authorization });
  }

  addPlayer(id, name, profileId) {
    return this.request('POST', this.userPath(id, '/players'), { name, uuid: profileId });
  }

  setPlayerUuid(id, playerId, profileId) {
    return this.request('PUT', this.userPath(id, `/players/${encodeURIComponent(playerId)}/uuid`), { uuid: profileId });
  }

  async lookup(name) {
    const result = await this.request('POST', this.yggdrasilPrefix + '/api/profiles/minecraft', [name], { authorization: null });
    return result.find(profile => profile.name.toLowerCase() === name.toLowerCase());
  }

  async verify(name, expectedId) {
    const profile = await this.lookup(name);
    if (!profile) throw new Error('Minecrauth не нашёл игровой профиль по нику.');
    if (uuid(profile.id) !== expectedId) {
      throw new Error('Minecrauth вернул другой UUID игрового профиля.');
    }
  }

  setBlocked(id, blocked) {
    return this.request('PUT', this.userPath(id, '/blocked'), { blocked }, { missing: blocked });
  }

  deleteUser(id) {
    return this.request('DELETE', this.userPath(id), undefined, { missing: true });
  }

  async claim(id, setupUpdatedAt) {
    const account = await this.passwordAccount(id);
    // Minecrauth exposes a flag for the separate game password, but only timestamps for the account password.
    const updatedAt = Date.parse(account.updated_at);
    const createdAt = Date.parse(account.created_at);
    // Older links lack the original updated_at. Minecrauth sets both timestamps together at account creation.
    const unchanged = setupUpdatedAt == null
      ? updatedAt >= createdAt && updatedAt - createdAt <= 1
      : Number.isFinite(updatedAt) && account.updated_at === setupUpdatedAt;
    if (account.game_password_set || !unchanged) return null;

    return this.passwordLink(account);
  }

  async resetPassword(id) {
    return this.passwordLink(await this.passwordAccount(id));
  }

  async passwordAccount(id) {
    const account = await this.user(id);
    if (!account || account.id !== id || account.blocked || account.is_admin) {
      throw new Error('Учётные данные Minecrauth недоступны.');
    }
    return account;
  }

  async passwordLink(account) {
    const { resetUrl, expiresInSeconds } = await this.request('POST', this.userPath(account.id, '/reset-token'));
    const url = new URL(resetUrl);
    if (url.origin !== this.publicUrl || url.username || url.password || !url.searchParams.get('token')) {
      throw new Error('Minecrauth вернул ссылку восстановления с неожиданным адресом.');
    }
    const expiresAt = Number.isSafeInteger(expiresInSeconds) && expiresInSeconds > 0
      ? Math.floor(Date.now() / 1000) + expiresInSeconds
      : null;
    return { email: account.email, url: url.href, expiresAt, hasGamePassword: account.game_password_set };
  }
}
