import assert from 'node:assert/strict';
import test from 'node:test';
import { Access, ApprovalDetailsRequired } from '../src/access.js';
import { DAY, PLAYER_ROLE, STAFF_ROLES, offlinePlayerUuid, password } from '../src/identity.js';
import { Minecraft } from '../src/minecraft.js';
import { Store } from '../src/store.js';

const old = offlinePlayerUuid('first');
const alternate = '12345678-1234-3234-8234-1234567890ac';

function fixture() {
  const store = new Store(':memory:');
  const roles = new Map();
  const target = { id: '123456789012345678', roles: { cache: roles } };
  const mainEntries = new Set();
  const testEntries = new Set();
  const gameProfiles = new Map();
  let account;
  const auth = {
    lookup: async name => gameProfiles.has(name) ? { name, id: gameProfiles.get(name).uuid } : undefined,
    verify: async (name, id) => assert.equal(gameProfiles.get(name)?.uuid, id),
    getOrCreateUser: async () => account ??= { id: 'account', blocked: false, is_admin: false },
    user: async id => account?.id === id ? account : null,
    players: async () => [...gameProfiles.values()],
    addPlayer: async (id, name, playerId) => gameProfiles.set(name, { uuid: playerId, name }),
    setBlocked: async (id, blocked) => { account.blocked = blocked; },
    deleteUser: async () => { account = null; gameProfiles.clear(); },
  };
  const server = entries => ({
    change: async (link, allowed) => allowed ? entries.add(link.player_uuid) : entries.delete(link.player_uuid),
  });
  const access = new Access({ store, auth, main: server(mainEntries), test: server(testEntries),
    discord: {
      playerRole: async (member, allowed) => {
        if (member && allowed) roles.set(PLAYER_ROLE, true);
        else roles.delete(PLAYER_ROLE);
      },
      sendCredentials: async () => {},
      approved: async () => {},
    },
  });
  const approve = (options = {}) => access.approve({
    member: target, actor: 'admin', threadId: 'thread', name: 'first',
    accountId: null, ...options,
  });
  const legacyStaffLink = ({ accountId = null, profileId = old, readOnly = false } = {}) => {
    store.run('INSERT INTO reservations (player_uuid, discord_id) VALUES (?,?)', profileId, target.id);
    store.run(`INSERT INTO links (discord_id, account_id, provision_password, player_uuid, name, scope, state, read_only_account)
      VALUES (?, ?, ?, ?, 'first', 'staff', 'provisioning', ?)`,
    target.id, accountId, accountId ? null : password(), profileId, Number(readOnly));
  };
  return { store, target, roles, mainEntries, testEntries, auth, access, approve, legacyStaffLink,
    removePlayer: name => gameProfiles.delete(name) };
}

test('offline player UUIDs match Minecraft and use the exact nickname case', () => {
  assert.equal(offlinePlayerUuid('Notch'), 'b50ad385-829d-3141-a216-7e7d7539ba7f');
  assert.notEqual(offlinePlayerUuid('Notch'), offlinePlayerUuid('notch'));
});

test('ordinary approval needs only a Discord member and a nickname to generate the offline UUID', async () => {
  const f = fixture();
  await assert.rejects(f.approve({ name: 'Первый' }), /латинских/);
  assert.equal(f.store.link(f.target.id), undefined);
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.store.link(f.target.id).player_uuid, old);
  assert.equal(f.store.link(f.target.id).rp_name, null);
});

test('a UUID corrected in Minecrauth replaces the managed OP and whitelist entries', async () => {
  const f = fixture();
  f.roles.set(STAFF_ROLES[0], true);
  const operatorCalls = [];
  for (const [label, server] of [['MAIN', f.access.main], ['TEST', f.access.test]]) {
    Object.assign(server, { label, operatorSync: true,
      setOperator: async (link, level) => operatorCalls.push([label, link.player_uuid, level]) });
  }
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  await f.auth.addPlayer('account', 'first', alternate);
  const changeTest = f.access.test.change;
  f.access.test.change = async () => { throw new Error('test is offline'); };
  await assert.rejects(f.access.sync(f.target.id, f.target), /test is offline/);
  assert.equal(f.store.link(f.target.id).player_uuid, old);

  f.access.test.change = changeTest;
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.store.link(f.target.id).player_uuid, alternate);
  assert.equal(f.store.get('SELECT player_uuid FROM reservations WHERE discord_id = ?', f.target.id).player_uuid, alternate);
  assert.deepEqual([...f.mainEntries], [alternate]);
  assert.deepEqual([...f.testEntries], [alternate]);
  assert.deepEqual(operatorCalls, [[old, 4], [old, 0], [alternate, 4]].flatMap(([id, level]) =>
    ['MAIN', 'TEST'].map(label => [label, id, level])));
});

test('a manually corrected UUID cannot take over a different member’s reserved UUID', async () => {
  const f = fixture();
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  f.store.run('INSERT INTO reservations (player_uuid, discord_id) VALUES (?,?)', alternate, 'other');
  await f.auth.addPlayer('account', 'first', alternate);
  await assert.rejects(f.access.sync(f.target.id, f.target), /UUID уже закреплён/);
  assert.equal(f.store.link(f.target.id).player_uuid, old);
  assert.deepEqual([...f.mainEntries], [old]);
});

test('changing UUID through Discord reserves it until sync and queues one moderator audit entry', async () => {
  const f = fixture();
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  const players = f.auth.players;
  f.auth.players = async () => (await players()).map(player => ({ ...player, id: 'profile-record' }));
  let writes = 0;
  f.auth.setPlayerUuid = async (accountId, playerId, profileId) => {
    assert.deepEqual([accountId, playerId, profileId], ['account', 'profile-record', alternate]);
    writes++;
    await f.auth.addPlayer(accountId, 'first', profileId);
    return { id: playerId, uuid: profileId };
  };
  f.store.run('INSERT INTO reservations (player_uuid, discord_id) VALUES (?,?)', alternate, 'other');
  await assert.rejects(f.access.changeUuid(f.target.id, 'moderator', alternate), /UUID уже закреплён/);
  assert.equal(writes, 0);
  f.store.run('DELETE FROM reservations WHERE discord_id = ?', 'other');

  assert.deepEqual(await f.access.changeUuid(f.target.id, 'moderator', alternate.replaceAll('-', '')),
    { uuid: alternate, changed: true });
  const changeTest = f.access.test.change;
  f.access.test.change = async () => { throw new Error('test is offline'); };
  await assert.rejects(f.access.sync(f.target.id, f.target), /test is offline/);
  const link = f.store.link(f.target.id);
  assert.equal(link.player_uuid, old);
  assert.equal(link.pending_player_uuid, alternate);
  assert.throws(() => f.access.checkUuidOwner('other', alternate), /UUID уже закреплён/);
  assert.deepEqual(await f.access.changeUuid(f.target.id, 'moderator', alternate), { uuid: alternate, changed: false });
  assert.equal(writes, 1);

  f.access.test.change = changeTest;
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.store.link(f.target.id).player_uuid, alternate);
  assert.equal(f.store.link(f.target.id).pending_player_uuid, null);
  assert.deepEqual([...f.mainEntries], [alternate]);
  const [event, ...duplicates] = f.store.pendingDiscordAudit().filter(item => item.action === 'profile_uuid_changed');
  assert.equal(duplicates.length, 0);
  assert.equal(event.actor_id, 'moderator');
  assert.equal(event.target_id, f.target.id);
  assert.equal(event.reason, `${old} → ${alternate}`);
});

test('a UUID rejected by Minecrauth is released and is not published as changed', async () => {
  const f = fixture();
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  f.auth.players = async () => [{ id: 'profile-record', name: 'first', uuid: old }];
  f.auth.setPlayerUuid = async () => { throw Object.assign(new Error('conflict'), { status: 409 }); };
  await assert.rejects(f.access.changeUuid(f.target.id, 'moderator', alternate), /UUID уже занят/);
  assert.equal(f.store.link(f.target.id).pending_player_uuid, null);
  assert.equal(f.store.pendingDiscordAudit().some(item => item.action === 'profile_uuid_changed'), false);
});

test('main approval creates a normal Minecrauth account for a staff member and syncs both servers', async () => {
  const f = fixture();
  f.roles.set(STAFF_ROLES[0], true);
  assert.equal(await f.auth.user('account'), null);
  let credentialsSent = false;
  f.access.discord.sendCredentials = async () => { credentialsSent = true; };

  await f.approve();
  await f.access.sync(f.target.id, f.target);
  assert.equal((await f.auth.user('account')).is_admin, false);
  assert.equal(f.store.link(f.target.id).synced, 1);
  assert.deepEqual([...f.mainEntries], [old]);
  assert.deepEqual([...f.testEntries], [old]);
  assert.equal(f.roles.has(PLAYER_ROLE), true);
  assert.equal(credentialsSent, true);

  f.roles.delete(STAFF_ROLES[0]);
  await f.access.sync(f.target.id, f.target, { removeTestAccess: true });
  assert.deepEqual([...f.mainEntries], [old]);
  assert.equal(f.testEntries.size, 0);
});

test('an offline test server does not block credentials for main approval of a staff member', async () => {
  const f = fixture();
  f.roles.set(STAFF_ROLES[1], true);
  const offline = new Error('test unavailable');
  f.access.test.change = async () => { throw offline; };
  let credentialsSent = false;
  f.access.discord.sendCredentials = async () => { credentialsSent = true; };

  await f.approve();
  await assert.rejects(f.access.sync(f.target.id, f.target), /test unavailable/);
  assert.equal(f.store.link(f.target.id).synced, 1);
  assert.deepEqual([...f.mainEntries], [old]);
  assert.equal(credentialsSent, true);
});

test('an existing Minecrauth profile requires explicit account confirmation', async () => {
  const f = fixture();
  const account = await f.auth.getOrCreateUser();
  await f.auth.addPlayer(account.id, 'first', old);
  await assert.rejects(f.approve(), ApprovalDetailsRequired);
  assert.equal(f.store.link(f.target.id), undefined);
  await f.approve({ accountId: account.id });
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.store.link(f.target.id).account_id, account.id);
  assert.equal(f.store.link(f.target.id).player_uuid, old);
});

test('a failed forum notification does not block credentials after access is granted', async () => {
  const f = fixture();
  let delivered = 0;
  f.access.discord.sendCredentials = async () => { delivered++; };
  f.access.discord.approved = async () => { throw new Error('Discord embed not permitted'); };

  await f.approve();
  await assert.rejects(f.access.sync(f.target.id, f.target), /Discord embed not permitted/);
  let link = f.store.link(f.target.id);
  assert.equal(link.synced, 1);
  assert.equal(link.approval_notice_pending, 1);
  assert.equal(link.dm_pending, 0);
  assert.equal(delivered, 1);
  assert.equal(f.roles.has(PLAYER_ROLE), true);

  f.access.discord.approved = async () => {};
  await f.access.sync(f.target.id, f.target);
  link = f.store.link(f.target.id);
  assert.equal(link.approval_notice_pending, 0);
  assert.equal(delivered, 1);
});

test('unconfirmed whitelist access still blocks the delivery of credentials', async () => {
  const f = fixture();
  f.access.main.change = async () => { throw new Error('RCON unavailable'); };
  f.access.discord.sendCredentials = async () => assert.fail('Access has not been granted');
  await f.approve();
  await assert.rejects(f.access.sync(f.target.id, f.target), /RCON unavailable/);
  const link = f.store.link(f.target.id);
  assert.equal(link.state, 'active');
  assert.equal(link.synced, 0);
  assert.equal(link.dm_pending, 1);
});

test('an arbitrary existing Minecrauth account cannot be adopted or later purged', async () => {
  const f = fixture();
  await f.auth.getOrCreateUser();
  await f.auth.addPlayer('account', 'second', alternate);
  await assert.rejects(f.approve({ accountId: 'account' }), /не владеет/);
  assert.equal(f.store.link(f.target.id), undefined);
  assert.ok(await f.auth.user('account'));
});

test('approval recreates a deleted Minecrauth account without changing the saved UUID', async () => {
  const f = fixture();
  const account = await f.auth.getOrCreateUser();
  account.id = 'deleted-account';
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.store.link(f.target.id).account_id, 'deleted-account');

  await f.auth.deleteUser();
  await assert.rejects(f.access.sync(f.target.id, f.target), /профиль Minecrauth недоступен/);
  assert.equal(f.store.link(f.target.id).state, 'active');
  await assert.rejects(f.approve({ name: 'another' }), /закреплён ник/);
  await f.approve();
  assert.equal(f.store.link(f.target.id).state, 'provisioning');
  assert.equal(f.store.link(f.target.id).account_id, null);
  await f.access.sync(f.target.id, f.target);

  const link = f.store.link(f.target.id);
  assert.equal(link.account_id, 'account');
  assert.equal(link.player_uuid, old);
  assert.equal(f.store.get('SELECT player_uuid FROM reservations WHERE discord_id = ?', f.target.id).player_uuid, old);
  assert.equal(f.roles.has(PLAYER_ROLE), true);
  assert.deepEqual([...f.mainEntries], [old]);
  assert.equal(f.store.get("SELECT count(*) AS total FROM audit WHERE action = 'deleted_account_recovery'").total, 1);
});

for (const missingAccountId of [false, true]) {
  test(`main approval recreates the missing account of a staff link ${missingAccountId ? 'without' : 'with'} its old account ID`, async () => {
    const f = fixture();
    f.roles.set(STAFF_ROLES[0], true);
    const account = await f.auth.getOrCreateUser();
    account.id = 'deleted-account';
    f.legacyStaffLink();
    await f.access.sync(f.target.id, f.target);
    await f.auth.deleteUser();
    if (missingAccountId) f.store.run('UPDATE links SET account_id = NULL WHERE discord_id = ?', f.target.id);

    await f.approve();
    const pending = f.store.link(f.target.id);
    assert.equal(pending.scope, 'main');
    assert.equal(pending.thread_id, 'thread');
    assert.equal(pending.state, 'provisioning');
    assert.equal(pending.player_uuid, old);
    let credentialsSent = false;
    f.access.discord.sendCredentials = async () => { credentialsSent = true; };
    await f.access.sync(f.target.id, f.target);

    const repaired = f.store.link(f.target.id);
    assert.equal(repaired.account_id, 'account');
    assert.equal(repaired.player_uuid, old);
    assert.equal(repaired.synced, 1);
    assert.equal((await f.auth.user('account')).is_admin, false);
    assert.equal(credentialsSent, true);
    assert.deepEqual([...f.mainEntries], [old]);
    assert.deepEqual([...f.testEntries], [old]);
  });
}

for (const scope of ['main', 'staff']) {
  test(`approval restores a missing player profile from a ${scope} link in the same account`, async () => {
    const f = fixture();
    f.roles.set(STAFF_ROLES[0], true);
    if (scope === 'staff') f.legacyStaffLink();
    else await f.approve();
    await f.access.sync(f.target.id, f.target);
    assert.ok(f.removePlayer('first'));
    f.auth.getOrCreateUser = () => assert.fail('Restoration must keep the original account');
    f.access.discord.sendCredentials = () => assert.fail('Restoration must not issue credentials again');

    await f.approve();
    await f.access.sync(f.target.id, f.target);
    const link = f.store.link(f.target.id);
    assert.equal(link.scope, 'main');
    assert.equal(link.account_id, 'account');
    assert.equal(link.player_uuid, old);
    assert.deepEqual(await f.auth.players('account'), [{ name: 'first', uuid: old }]);
    assert.deepEqual([...f.mainEntries], [old]);
    assert.equal(f.store.get("SELECT actor_id FROM audit WHERE action = 'missing_profile_restored'").actor_id, 'admin');
  });
}

test('approval refuses to restore an empty account when Minecrauth already resolves the name', async () => {
  const f = fixture();
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  assert.ok(f.removePlayer('first'));
  f.auth.lookup = async () => ({ name: 'first', id: alternate });
  f.auth.addPlayer = () => assert.fail('Restoration must not claim an occupied name');

  await assert.rejects(f.approve(), /Ник уже занят/);
  assert.equal(f.store.link(f.target.id).player_uuid, old);
});

test('approval leaves existing links intact if Minecrauth is unavailable or access was revoked', async () => {
  const f = fixture();
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  await assert.rejects(f.approve(), /действующая привязка/);
  f.auth.user = async () => { throw new Error('Minecrauth HTTP 503'); };
  await assert.rejects(f.approve(), /HTTP 503/);
  assert.equal(f.store.link(f.target.id).account_id, 'account');
  assert.equal(f.store.link(f.target.id).state, 'active');

  f.access.revoke(f.target.id, 'admin', 1, 'reason');
  f.auth.user = async () => null;
  await assert.rejects(f.approve(), /Доступ участника отозван/);
  assert.equal(f.store.link(f.target.id).state, 'suspended');
  assert.equal(f.store.link(f.target.id).account_id, 'account');
});

test('temporary revoke removes main access, then restores it only for a current member', async () => {
  const f = fixture();
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  f.access.revoke(f.target.id, 'admin', 1, 'reason');
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.mainEntries.size, 0);
  f.store.run('UPDATE links SET until_ms = ? WHERE discord_id = ?', Date.now() - DAY, f.target.id);
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.mainEntries.has(old), true);
  f.roles.delete(PLAYER_ROLE);
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.store.link(f.target.id).state, 'revoked');
  assert.equal(f.mainEntries.size, 0);
});

test('unban before deletion restores the same account; after deletion the UUID stays reserved', async () => {
  const f = fixture();
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  f.access.ban(f.target.id, 'admin', 'reason');
  await f.access.sync(f.target.id, f.target);
  assert.equal((await f.auth.user('account')).blocked, true);
  assert.equal(f.mainEntries.size, 0);

  f.access.unban(f.target.id, 'admin', '');
  await f.access.sync(f.target.id, f.target);
  assert.equal((await f.auth.user('account')).blocked, false);
  assert.equal(f.mainEntries.has(old), true);

  f.access.ban(f.target.id, 'admin', 'reason');
  f.store.run('UPDATE bans SET delete_at = 0 WHERE discord_id = ?', f.target.id);
  await f.access.sync(f.target.id, f.target);
  assert.equal(await f.auth.user('account'), null);
  assert.equal(f.store.ban(f.target.id).state, 'purged');
  assert.equal(f.store.link(f.target.id), undefined);
  await assert.rejects(f.approve(), /действует бан/);
  await assert.rejects(f.approve({ member: { ...f.target, id: 'other' } }), /закреплён/);

  f.access.unban(f.target.id, 'admin', '');
  await f.access.sync(f.target.id, f.target);
  await f.approve();
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.mainEntries.has(old), true);
});

test('test access follows either staff role without writing main access', async () => {
  const f = fixture();
  f.roles.set(STAFF_ROLES[1], true);
  f.legacyStaffLink();
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.mainEntries.size, 0);
  assert.equal(f.testEntries.has(old), true);
  f.roles.clear();
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.testEntries.size, 0);
});

test('a legacy privileged staff link retains test access and protects its credentials', async () => {
  const f = fixture();
  f.roles.set(STAFF_ROLES[0], true);
  const account = await f.auth.getOrCreateUser();
  account.is_admin = true;
  await f.auth.addPlayer(account.id, 'first', alternate);
  await f.auth.addPlayer(account.id, 'second', old);
  f.auth.addPlayer = () => assert.fail('Privileged profiles must never be created by the bot');
  f.auth.setBlocked = () => assert.fail('Privileged accounts must never be blocked by the bot');
  f.auth.deleteUser = () => assert.fail('Privileged accounts must never be deleted by the bot');
  f.access.discord.sendCredentials = () => assert.fail('Privileged credentials must never be reset');

  f.legacyStaffLink({ accountId: account.id, profileId: alternate, readOnly: true });
  await f.access.sync(f.target.id, f.target);
  const link = f.store.link(f.target.id);
  assert.equal(link.read_only_account, 1);
  assert.equal(link.dm_pending, 0);
  assert.equal(link.player_uuid, alternate);
  assert.deepEqual([...f.testEntries], [alternate]);
  assert.equal(f.mainEntries.size, 0);

  f.roles.clear();
  await f.access.sync(f.target.id, f.target);
  assert.equal(f.testEntries.size, 0);
  assert.throws(() => f.access.ban(f.target.id, 'admin', 'reason'), /только доступом на тестовый/);
  await assert.rejects(f.approve(), /только на тестовом сервере/);
});

test('approval on the main server rejects a Minecrauth administrator account', async () => {
  const f = fixture();
  const account = await f.auth.getOrCreateUser();
  account.is_admin = true;
  await f.auth.addPlayer(account.id, 'first', old);
  await assert.rejects(f.approve({ accountId: account.id }), /без прав администратора/);
  assert.equal(f.store.link(f.target.id), undefined);
});

test('either staff role grants level 4 on both servers and removing both revokes by stored UUID', async () => {
  const f = fixture();
  const calls = [];
  for (const [label, server] of [['MAIN', f.access.main], ['TEST', f.access.test]]) {
    Object.assign(server, {
      label,
      operatorSync: true,
      setOperator: async (link, level) => calls.push([label, link.player_uuid, level]),
    });
  }
  f.roles.set(STAFF_ROLES[0], true);
  f.legacyStaffLink();
  for (const label of ['MAIN', 'TEST']) {
    f.store.run('INSERT INTO managed_operators (server, player_uuid, applied_level) VALUES (?, ?, 2)', label, old);
  }
  await f.access.sync(f.target.id, f.target);
  f.roles.set(STAFF_ROLES[1], true);
  await f.access.sync(f.target.id, f.target);
  f.roles.delete(STAFF_ROLES[0]);
  await f.access.sync(f.target.id, f.target);
  f.roles.clear();
  await f.access.sync(f.target.id, f.target);
  await f.access.sync(f.target.id, f.target);
  assert.deepEqual(calls, [4, 4, 4, 0].flatMap(level => [
    ['MAIN', old, level],
    ['TEST', old, level],
  ]));
  assert.equal(f.store.all('SELECT * FROM managed_operators').length, 0);
});

test('a stopped test server does not block operator sync on the main server', async () => {
  const f = fixture();
  f.roles.set(STAFF_ROLES[1], true);
  const offline = new Error('test RCON unavailable');
  Object.assign(f.access.main, { label: 'MAIN', operatorSync: true,
    setOperator: async (link, level) => assert.deepEqual([link.player_uuid, level], [old, 4]),
  });
  Object.assign(f.access.test, { label: 'TEST', operatorSync: true,
    setOperator: async () => { throw offline; },
    change: async () => { throw offline; },
  });
  f.legacyStaffLink();
  await assert.rejects(f.access.sync(f.target.id, f.target), /test RCON unavailable/);
  const permissions = f.store.all('SELECT server, applied_level FROM managed_operators ORDER BY server');
  assert.deepEqual(permissions.map(row => [row.server, row.applied_level]), [['MAIN', 4], ['TEST', 0]]);
});

test('a later successful RCON probe resumes writes after a Minecraft outage', async () => {
  const server = new Minecraft({ label: 'TEST', operatorSync: true });
  const error = new Error('RCON unavailable');
  let running = false;
  server.checkOperators = async () => {
    if (!running) throw error;
  };
  server.checkConfiguration = async () => {};
  server.whitelist = async () => [{ uuid: old, name: 'first' }];
  const link = { player_uuid: old, name: 'first' };
  await assert.rejects(server.probe(), /RCON unavailable/);
  await assert.rejects(server.change(link, true), /RCON unavailable/);
  running = true;
  await server.probe();
  assert.equal(server.availabilityError, null);
  await server.change(link, true);
});

test('whitelist replacement uses exact UUIDs even when both entries have the same name', async () => {
  const server = new Minecraft({ label: 'MAIN' });
  const entries = new Map([[old, { uuid: old, name: 'first' }]]);
  server.checkConfiguration = async () => {};
  server.whitelist = async () => [...entries.values()];
  server.profiles = async () => [];
  server.send = async command => {
    if (command === 'lisyanskwhitelist ping') return 'LISYANSK_WHITELIST 1';
    const [, id, allowed, name] = command.match(/^lisyanskwhitelist (\S+) (true|false) (\w+)$/);
    if (allowed === 'true') entries.set(id, { uuid: id, name });
    else entries.delete(id);
    return `LISYANSK_WHITELIST ${id} ${allowed}`;
  };
  const auth = { verify: async (name, id) => assert.deepEqual([name, id], ['first', alternate]) };
  await server.change({ player_uuid: alternate, name: 'first' }, true, auth);
  await server.change({ player_uuid: old, name: 'first' }, false, auth);
  assert.deepEqual(await server.whitelist(), [{ uuid: alternate, name: 'first' }]);
});
