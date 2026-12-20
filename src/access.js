import { DAY, InputError, PLAYER_ROLE, isStaff, offlinePlayerUuid, operatorLevel, password, playerName, uuid } from './identity.js';

export class ApprovalDetailsRequired extends InputError {}

export class Access {
  constructor({ store, auth, main, test, discord }) {
    Object.assign(this, { store, auth, main, test, discord });
  }

  async approve({ member, actor, threadId, name, accountId }) {
    const id = member.id;
    if (this.store.ban(id)) throw new InputError('У участника действует бан проекта.');
    if (accountId && !/^[a-zA-Z0-9_-]{1,80}$/.test(accountId)) throw new InputError('Некорректный ID аккаунта Minecrauth.');
    playerName(name);
    const existing = this.store.link(id);
    if (existing) {
      if (existing.scope === 'staff' && ['active', 'provisioning'].includes(existing.state)) {
        if (existing.read_only_account) {
          throw new InputError('Старая привязка использует административный аккаунт Minecrauth и доступна только на тестовом сервере.');
        }
        if (this.store.get('SELECT 1 FROM links WHERE thread_id = ? AND discord_id <> ?', threadId, id)) {
          throw new InputError('Публикация уже привязана к другому участнику.');
        }
        return this.resumeApproval(existing, { name, accountId, actor, threadId });
      }
      if (existing.scope === 'main' && existing.thread_id === threadId &&
          ['active', 'provisioning'].includes(existing.state)) {
        return this.resumeApproval(existing, { name, accountId, actor, threadId });
      }
      if (['revoked', 'suspended'].includes(existing.state)) {
        throw new InputError('Доступ участника отозван. Для возврата доступа используйте /restore.');
      }
      throw new InputError('У участника уже есть привязка. Повторите команду в исходной публикации.');
    }
    if (this.store.get('SELECT 1 FROM links WHERE name = ? OR thread_id = ?', name, threadId)) {
      throw new InputError('Ник или публикация уже привязаны к другому участнику.');
    }
    const reserved = this.store.get('SELECT player_uuid FROM reservations WHERE discord_id = ?', id)?.player_uuid;
    const adoptedUuid = accountId ? await this.checkAdoption(accountId, name, reserved) : null;
    const profileId = adoptedUuid ?? reserved ?? offlinePlayerUuid(name);
    this.checkUuidOwner(id, profileId);
    if (!accountId && await this.auth.lookup(name)) {
      throw new ApprovalDetailsRequired('Ник уже существует в Minecrauth. Подтвердите владельца и укажите ID его аккаунта.');
    }
    this.store.transaction(() => {
      this.store.run('INSERT OR IGNORE INTO reservations VALUES (?,?)', profileId, id);
      this.store.run(`INSERT INTO links
        (discord_id, account_id, provision_password, setup_account_updated_at, player_uuid, name, scope, state, thread_id)
        VALUES (?,?,?,?,?,?,'main','provisioning',?)`,
        id, accountId, accountId ? null : password(), accountId ? '' : null, profileId, name, threadId);
      this.store.audit('approve_requested', actor, id);
    });
  }

  async resumeApproval(link, { name, accountId, actor, threadId }) {
    if (link.name.toLowerCase() !== name.toLowerCase()) {
      throw new InputError('У заявки уже закреплён ник. Используйте данные исходного игрового профиля.');
    }

    const account = link.account_id && !link.read_only_account ? await this.auth.user(link.account_id) : undefined;
    const accountMissing = !link.read_only_account && (account === null || (!link.account_id && link.state === 'active'));
    const promoting = link.scope === 'staff';
    if (link.state === 'active' && !accountMissing) {
      if (accountId && accountId !== link.account_id) {
        throw new InputError('К заявке уже привязан другой аккаунт Minecrauth.');
      }
      const restored = await this.restoreMissingProfile(link, account, actor);
      if (!promoting) {
        if (restored) return;
        throw new InputError('У участника уже есть действующая привязка.');
      }
      if (account.blocked || account.is_admin) {
        throw new InputError('Для одобрения нужен действующий аккаунт Minecrauth без прав администратора.');
      }
      if (!await this.verifyLinkedProfile(link, await this.auth.players(account.id))) {
        throw new InputError('Подтверждённый игровой профиль Minecrauth недоступен.');
      }
      this.store.transaction(() => {
        this.store.run("UPDATE links SET scope = 'main', thread_id = ?, synced = 0 WHERE discord_id = ?",
          threadId, link.discord_id);
        this.store.audit('approve_requested', actor, link.discord_id);
      });
      return;
    }
    if (link.account_id && !accountMissing) {
      if (accountId && accountId !== link.account_id) {
        throw new InputError('К заявке уже привязан другой аккаунт Minecrauth.');
      }
      if (promoting) this.store.transaction(() => {
        this.store.run("UPDATE links SET scope = 'main', thread_id = ? WHERE discord_id = ?", threadId, link.discord_id);
        this.store.audit('approve_requested', actor, link.discord_id);
      });
      return;
    }

    if (accountId) await this.checkAdoption(accountId, link.name, link.player_uuid);
    if (!accountId && await this.auth.lookup(link.name)) {
      throw new ApprovalDetailsRequired('Ник уже существует в Minecrauth. Подтвердите владельца и укажите ID его аккаунта.');
    }
    if (!accountMissing && !accountId && !promoting) return;

    this.store.transaction(() => {
      this.store.run(`UPDATE links SET account_id = ?, provision_password = ?, setup_account_updated_at = ?,
        scope = 'main', thread_id = ?, state = 'provisioning', role_granted = 0, synced = 0, dm_pending = 0 WHERE discord_id = ?`,
        accountId, accountId ? null : link.provision_password ?? password(), accountId ? '' : null, threadId, link.discord_id);
      if (promoting) this.store.audit('approve_requested', actor, link.discord_id);
      if (accountMissing) this.store.audit('deleted_account_recovery', actor, link.discord_id);
    });
  }

  async restoreMissingProfile(link, account, actor) {
    if (!account || account.id !== link.account_id || account.blocked || account.is_admin || link.read_only_account) {
      return false;
    }
    if ((await this.auth.players(account.id)).length) return false;
    if (await this.auth.lookup(link.name)) {
      throw new InputError('Ник уже занят в Minecrauth. Проверьте владельца игрового профиля перед восстановлением.');
    }

    await this.auth.addPlayer(account.id, link.name, link.player_uuid);
    await this.auth.verify(link.name, link.player_uuid);
    this.store.audit('missing_profile_restored', actor, link.discord_id, `UUID ${link.player_uuid}`);
    return true;
  }

  async checkAdoption(id, name, profileId) {
    if (this.store.get('SELECT 1 FROM links WHERE account_id = ?', id)) {
      throw new InputError('Аккаунт Minecrauth уже привязан.');
    }
    const account = await this.auth.user(id);
    if (!account || account.blocked) {
      throw new InputError('Для привязки нужен действующий игровой аккаунт Minecrauth.');
    }
    if (account.is_admin) {
      throw new InputError('Для одобрения нужен аккаунт Minecrauth без прав администратора.');
    }
    const players = await this.auth.players(id);
    const player = players.find(entry => entry.name.toLowerCase() === name.toLowerCase() &&
      (!profileId || uuid(entry.uuid) === profileId));
    if (!player || players.length !== 1) {
      throw new InputError('Указанный аккаунт Minecrauth не владеет подходящим игровым профилем с таким ником и UUID.');
    }
    return uuid(player.uuid);
  }

  checkUuidOwner(id, profileId) {
    const owner = this.store.get(`SELECT discord_id FROM reservations WHERE player_uuid = ? AND discord_id <> ?
      UNION ALL SELECT discord_id FROM links WHERE (player_uuid = ? OR pending_player_uuid = ?) AND discord_id <> ?`,
      profileId, id, profileId, profileId, id);
    if (owner) throw new InputError('Этот UUID уже закреплён за другим участником.');
  }

  async changeUuid(id, actor, requestedUuid) {
    const next = uuid(requestedUuid.trim());
    const link = this.store.link(id);
    if (!link?.account_id || link.state !== 'active' || this.store.ban(id) || link.read_only_account) {
      throw new InputError('Сменить UUID можно только у активного игрового аккаунта без бана.');
    }
    const account = await this.auth.user(link.account_id);
    if (!account || account.id !== link.account_id || account.blocked || account.is_admin) {
      throw new InputError('Нужен действующий аккаунт Minecrauth без прав администратора.');
    }
    const players = await this.auth.players(account.id);
    if (players.length !== 1 || !players[0].id) {
      throw new InputError('В привязанном аккаунте Minecrauth должен быть ровно один игровой профиль.');
    }
    const player = players[0];
    const previous = uuid(player.uuid);
    this.checkUuidOwner(id, next);
    if (previous === next) return { uuid: next, changed: false };
    if (previous !== link.player_uuid || (link.pending_player_uuid && link.pending_player_uuid !== next)) {
      throw new InputError('Предыдущее изменение UUID ещё синхронизируется. Повторите команду после синхронизации.');
    }

    // Reserve the new UUID before calling Minecrauth. Reconciliation resolves an interrupted request.
    this.store.run('UPDATE links SET pending_player_uuid = ? WHERE discord_id = ?', next, id);
    let updated;
    try {
      updated = await this.auth.setPlayerUuid(account.id, player.id, next);
    } catch (error) {
      if ([400, 404, 409].includes(error.status)) {
        this.store.run('UPDATE links SET pending_player_uuid = NULL WHERE discord_id = ?', id);
        if (error.status === 409) throw new InputError('Этот UUID уже занят игровым профилем в Minecrauth.');
      }
      throw error;
    }
    if (updated?.id !== player.id || uuid(updated.uuid) !== next) {
      throw new Error('Minecrauth не подтвердил смену UUID игрового профиля.');
    }
    this.store.transaction(() => {
      this.store.run('UPDATE links SET synced = 0 WHERE discord_id = ?', id);
      this.store.audit('profile_uuid_changed', actor, id, `${previous} → ${next}`);
    });
    return { uuid: next, changed: true };
  }

  async verifyLinkedProfile(link, players) {
    const profile = link.read_only_account ? players.find(player => uuid(player.uuid) === link.player_uuid) :
      players.length === 1 ? players[0] : null;
    if (!profile) return null;
    const name = playerName(profile.name);
    const profileId = uuid(profile.uuid);
    await this.auth.verify(name, profileId);
    if (profileId === link.player_uuid) {
      if (name === link.name && !link.pending_player_uuid) return link;
      this.store.run('UPDATE links SET name = ?, pending_player_uuid = NULL WHERE discord_id = ?', name, link.discord_id);
      return this.store.link(link.discord_id);
    }

    this.checkUuidOwner(link.discord_id, profileId);
    if (this.store.get('SELECT 1 FROM links WHERE name = ? AND discord_id <> ?', name, link.discord_id)) {
      throw new InputError('Этот ник уже закреплён за другим участником.');
    }
    const operatorError = await this.syncOperators(link, 0);
    if (operatorError) throw operatorError;
    // Keep the original UUID in SQLite until both configured servers confirm removal.
    for (const server of [this.main, this.test].filter(Boolean)) await server.change(link, false, this.auth);
    this.store.transaction(() => {
      this.store.run(`INSERT INTO reservations (player_uuid, discord_id) VALUES (?,?)
        ON CONFLICT(discord_id) DO UPDATE SET player_uuid = excluded.player_uuid`, profileId, link.discord_id);
      this.store.run('UPDATE links SET player_uuid = ?, pending_player_uuid = NULL, name = ?, synced = 0 WHERE discord_id = ?',
        profileId, name, link.discord_id);
      this.store.audit('profile_uuid_updated', null, link.discord_id, `${link.player_uuid} → ${profileId}`);
    });
    return this.store.link(link.discord_id);
  }

  async provision(link) {
    const providerProfile = await this.auth.lookup(link.name);
    if (providerProfile && !link.account_id) {
      throw new InputError('Ник уже существует в Minecrauth. Подтвердите аккаунт и укажите его ID.');
    }
    const account = await this.auth.getOrCreateUser(link.discord_id, link.name, link.account_id, link.provision_password);
    if (!account || account.blocked || (account.is_admin && !link.read_only_account)) {
      throw new InputError('Для привязки нужен действующий игровой аккаунт Minecrauth без прав администратора.');
    }
    if (!link.account_id) {
      this.store.run(`UPDATE links SET account_id = ?, provision_password = NULL, setup_account_updated_at = ?
        WHERE discord_id = ?`, account.id, account.updated_at ?? '', link.discord_id);
    }
    const players = await this.auth.players(account.id);
    if (!link.read_only_account && !players.length && !providerProfile) {
      await this.auth.addPlayer(account.id, link.name, link.player_uuid);
      await this.auth.verify(link.name, link.player_uuid);
    } else if (!players.some(player => player.name.toLowerCase() === link.name.toLowerCase()) ||
        !await this.verifyLinkedProfile(link, players)) {
      throw new InputError('У указанного аккаунта Minecrauth должен быть один профиль с подтверждённым ником и UUID.');
    }
    this.store.transaction(() => {
      this.store.run("UPDATE links SET state = 'active', dm_pending = ? WHERE discord_id = ?",
        Number(!link.read_only_account), link.discord_id);
      this.store.audit('profile_verified', null, link.discord_id);
    });
    return this.store.link(link.discord_id);
  }

  revoke(id, actor, days, reason) {
    const link = this.store.link(id);
    if (!link || link.scope !== 'main' || link.state === 'provisioning' || this.store.ban(id)) {
      throw new InputError('У участника нет допуска, который можно отозвать.');
    }
    const until = days ? Date.now() + days * DAY : null;
    this.store.transaction(() => {
      this.store.run('UPDATE links SET state = ?, until_ms = ?, synced = 0 WHERE discord_id = ?',
        until ? 'suspended' : 'revoked', until, id);
      this.store.audit(until ? 'suspend' : 'revoke', actor, id,
        until ? `До ${new Date(until).toISOString()}. ${reason}` : reason);
    });
  }

  restore(id, actor) {
    const link = this.store.link(id);
    if (!link || link.scope !== 'main' || !['revoked', 'suspended'].includes(link.state) || this.store.ban(id)) {
      throw new InputError('У участника нет отзыва, который можно снять.');
    }
    this.store.transaction(() => {
      this.store.run("UPDATE links SET state = 'active', until_ms = NULL, role_granted = 0, synced = 0 WHERE discord_id = ?", id);
      this.store.audit('restore', actor, id);
    });
  }

  ban(id, actor, reason) {
    if (!this.main || !this.test) throw new InputError('Для бана проекта включите синхронизацию обоих серверов.');
    if (this.store.ban(id)) throw new InputError('Для участника уже сохранён бан проекта.');
    const link = this.store.link(id);
    if (link?.read_only_account) throw new InputError('Эта привязка управляет только доступом на тестовый сервер.');
    this.store.transaction(() => {
      this.store.run("INSERT INTO bans (discord_id, player_uuid, delete_at, state) VALUES (?,?,?,'banned')",
        id, link?.player_uuid ?? null, Date.now() + 7 * DAY);
      this.store.run('UPDATE links SET synced = 0 WHERE discord_id = ?', id);
      this.store.audit('ban', actor, id, reason);
    });
  }

  unban(id, actor, reason) {
    const ban = this.store.ban(id);
    if (!ban) throw new InputError('Бан проекта для этого участника не найден.');
    this.store.transaction(() => {
      this.store.run("UPDATE bans SET state = 'lifting' WHERE discord_id = ?", id);
      this.store.audit('unban', actor, id, reason);
    });
  }

  async applyAuthBan(ban, link) {
    if (!link?.account_id || link.read_only_account) return;
    const account = await this.auth.user(link.account_id);
    if (!account) return;
    if (account.is_admin) throw new Error('Автоматическая блокировка админского аккаунта Minecrauth остановлена.');
    if (!account.blocked) {
      // Record ownership before the request so /unban can recover from a lost response.
      this.store.run('UPDATE bans SET bot_block = 1 WHERE discord_id = ?', ban.discord_id);
      await this.auth.setBlocked(account.id, true);
    }
  }

  async liftBan(ban, link) {
    if (ban.bot_block && link?.account_id && !link.read_only_account) {
      const account = await this.auth.user(link.account_id);
      if (account?.blocked) {
        if (account.is_admin) throw new Error('Статус админского аккаунта Minecrauth требует ручной проверки.');
        await this.auth.setBlocked(account.id, false);
      }
      if (!account) this.store.run('DELETE FROM links WHERE discord_id = ?', ban.discord_id);
    }
    this.store.run('DELETE FROM bans WHERE discord_id = ?', ban.discord_id);
  }

  async syncOperators(link, level) {
    const targets = [this.main, this.test].filter(server => server?.operatorSync);
    const results = await Promise.allSettled(targets.map(async server => {
      const keys = [server.label, link.player_uuid];
      const previous = this.store.get(
        'SELECT applied_level FROM managed_operators WHERE server = ? AND player_uuid = ?', ...keys);
      if (level === 0 && !previous) return;
      if (!previous) this.store.run('INSERT INTO managed_operators (server, player_uuid) VALUES (?,?)', ...keys);
      await server.setOperator(link, level);
      this.store.transaction(() => {
        if (level === 0) {
          this.store.run('DELETE FROM managed_operators WHERE server = ? AND player_uuid = ?', ...keys);
        } else {
          this.store.run('UPDATE managed_operators SET applied_level = ? WHERE server = ? AND player_uuid = ?',
            level, ...keys);
        }
        if (previous?.applied_level !== level || level === 0) {
          this.store.audit('operator_synced', null, link.discord_id,
            `${server.label} · ${link.player_uuid} · уровень ${level}`);
        }
      });
    }));
    return results.find(result => result.status === 'rejected')?.reason;
  }

  async sync(id, member, { removeTestAccess = false } = {}) {
    let link = this.store.link(id);
    let ban = this.store.ban(id);
    const staff = isStaff(member);
    if (ban?.state === 'lifting') {
      await this.liftBan(ban, link);
      ban = null;
      link = this.store.link(id);
    }
    if (ban && !staff && ban.state !== 'purged') {
      const errors = [];
      const attempt = async task => {
        try { await task(); } catch (error) { errors.push(error); }
      };
      if (link) {
        const operatorError = await this.syncOperators(link, 0);
        if (operatorError) errors.push(operatorError);
      }
      await attempt(() => this.applyAuthBan(ban, link));
      if (link && this.main && link.scope === 'main') await attempt(() => this.main.change(link, false, this.auth));
      if (link && this.test) await attempt(() => this.test.change(link, false, this.auth));
      await attempt(() => this.discord.playerRole(member, false));
      if (errors.length) throw errors[0];
      this.store.run('UPDATE links SET role_granted = 0 WHERE discord_id = ?', id);
      if (ban.delete_at <= Date.now()) {
        if (!this.main || !this.test) throw new Error('Для завершения бана включите синхронизацию обоих серверов.');
        if (link?.account_id && !link.read_only_account) {
          const account = await this.auth.user(link.account_id);
          if (account?.is_admin || (account && !account.blocked)) throw new Error('Удаление Minecrauth требует ручной проверки.');
          await this.auth.deleteUser(link.account_id);
        }
        this.store.transaction(() => {
          this.store.run('DELETE FROM links WHERE discord_id = ?', id);
          this.store.run("UPDATE bans SET state = 'purged', bot_block = 0 WHERE discord_id = ?", id);
          this.store.audit('profile_purged', null, id);
        });
      }
      return;
    }
    if (!link || ban) return;
    if (link.state === 'provisioning') {
      if (!member || (link.scope === 'staff' && !staff)) return;
      link = await this.provision(link);
    }
    const level = operatorLevel(member);
    let operatorError = level === 0 ? await this.syncOperators(link, 0) : null;
    if (!staff && link.scope === 'main') {
      const roleMissing = !member?.roles.cache.has(PLAYER_ROLE);
      if ((!member && ['active', 'suspended'].includes(link.state)) ||
          (link.state === 'active' && link.role_granted && roleMissing)) {
        this.revoke(id, null, null, member ? 'Роль снята вручную.' : 'Участник вышел из Discord.');
        link = this.store.link(id);
      } else if (member && link.state === 'suspended' && link.until_ms <= Date.now()) {
        this.restore(id, null);
        link = this.store.link(id);
      }
    }
    const wantsProfile = staff || (member && link.scope === 'main' && link.state === 'active');
    const account = wantsProfile && link.account_id && await this.auth.user(link.account_id);
    const needsProfile = Boolean(account && !account.blocked &&
      (!account.is_admin || (staff && link.scope === 'staff' && link.read_only_account)));
    let profileReady = false;
    if (needsProfile) {
      const verified = await this.verifyLinkedProfile(link, await this.auth.players(link.account_id));
      if (verified) {
        link = verified;
        profileReady = true;
      }
    }
    if (level > 0) operatorError = await this.syncOperators(link, profileReady ? level : 0);
    let allowed = Boolean(link.scope === 'staff' && staff && this.test && profileReady);
    const errors = [];
    if (link.scope === 'main' && this.main) {
      allowed = Boolean(member && link.state === 'active' && profileReady);
      try {
        if (allowed) {
          await this.main.change(link, true, this.auth);
          await this.discord.playerRole(member, true);
        } else {
          this.store.run('UPDATE links SET synced = 0, role_granted = 0 WHERE discord_id = ?', id);
          const results = await Promise.allSettled([
            this.main.change(link, false, this.auth),
            this.discord.playerRole(member, false),
          ]);
          const failure = results.find(result => result.status === 'rejected');
          if (failure) throw failure.reason;
        }
        this.store.run('UPDATE links SET role_granted = ? WHERE discord_id = ?', Number(allowed), id);
      } catch (error) {
        allowed = false;
        errors.push(error);
      }
    }
    if (this.test && (staff || link.scope === 'staff' || removeTestAccess)) {
      try {
        await this.test.change(link, staff && profileReady, this.auth);
      } catch (error) {
        if (link.scope === 'staff') allowed = false;
        errors.push(error);
      }
    }
    if (operatorError) errors.push(operatorError);
    if (wantsProfile && !profileReady) throw new Error('Подтверждённый игровой профиль Minecrauth недоступен.');
    if (!allowed) {
      if (errors.length) throw errors[0];
      return;
    }
    if (!link.synced) {
      this.store.transaction(() => {
        this.store.run('UPDATE links SET synced = 1, approval_notice_pending = ? WHERE discord_id = ?',
          Number(Boolean(link.thread_id)), id);
        this.store.audit('access_synced', null, id);
      });
      link = this.store.link(id);
    }

    const notifications = [];
    if (link.approval_notice_pending) {
      notifications.push(this.discord.approved(link).then(() => {
        this.store.run('UPDATE links SET approval_notice_pending = 0 WHERE discord_id = ?', id);
      }));
    }
    if (link.dm_pending && member && !link.read_only_account) {
      notifications.push(this.discord.sendCredentials(member, link).then(() => {
        this.store.run('UPDATE links SET dm_pending = 0 WHERE discord_id = ?', id);
      }));
    }
    const failure = (await Promise.allSettled(notifications)).find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    if (errors.length) throw errors[0];
  }
}
