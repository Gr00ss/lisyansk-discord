import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../src/config.js';
import { Minecrauth } from '../src/minecrauth.js';

const domain = 'lisyansk.xyz';
const email = `First_Player@${domain}`;
const oldEmail = 'discord-123456789012345678@lisyansk.invalid';
const discordId = '123456789012345678';
const secret = 'provisioning-password';

function provider() {
  return new Minecrauth({ adminPrefix: '/admin', apiPrefix: '/api', loginDomain: domain });
}

test('UUID update calls the Minecrauth admin API for the linked player record', async () => {
  const auth = provider();
  const id = 'f0e0c54a-bfa0-3dcf-a8cd-24385be970f2';
  auth.request = async (method, path, body) => {
    assert.deepEqual([method, path, body], ['PUT', '/admin/users/account/players/record/uuid', { uuid: id }]);
    return { id: 'record', uuid: id };
  };
  assert.deepEqual(await auth.setPlayerUuid('account', 'record', id), { id: 'record', uuid: id });
});

test('the legacy default uses the configured project domain for new game logins', () => {
  const env = {
    DISCORD_GUILD_ID: discordId,
    DISCORD_TOKEN: 'test',
    MINECRAUTH_INTERNAL_URL: 'http://127.0.0.1:25585',
    MINECRAUTH_PUBLIC_URL: 'https://auth.example.invalid',
    MINECRAUTH_ADMIN_EMAIL: 'admin@example.invalid',
    MINECRAUTH_ADMIN_PASSWORD: 'test',
    MINECRAUTH_LOGIN_DOMAIN: 'lisyansk.invalid',
  };
  assert.equal(config(env).auth.loginDomain, domain);
  assert.equal(config({ ...env, MINECRAUTH_LOGIN_DOMAIN: 'other.example' }).auth.loginDomain, 'other.example');
});

test('creates a Minecrauth login from the Minecraft name', async () => {
  const auth = provider();
  auth.users = async () => [];
  auth.request = async (method, path, body) => {
    assert.deepEqual([method, path, body], ['POST', '/admin/users', { email, password: secret, isAdmin: false }]);
    return { id: 'new', email };
  };
  assert.equal((await auth.getOrCreateUser(discordId, 'First_Player', null, secret)).email, email);
});

test('continues a legacy unfinished creation without recreating the Minecrauth account', async () => {
  const auth = provider();
  auth.users = async () => [{ id: 'same', email: oldEmail }];
  const calls = [];
  auth.request = async (method, path, body, options) => {
    calls.push([method, path]);
    assert.equal(options.authorization, 'Basic ' + Buffer.from(`${oldEmail}:${secret}`).toString('base64'));
    if (method === 'GET') return { id: 'same', email: oldEmail };
    assert.deepEqual(body, { email });
    return { id: 'same', email };
  };
  assert.deepEqual(await auth.getOrCreateUser(discordId, 'First_Player', null, secret), { id: 'same', email });
  assert.deepEqual(calls, [['GET', '/api/me'], ['PUT', '/api/me/email']]);
});

test('requires ownership of a preexisting login and never renames an already linked account', async () => {
  const auth = provider();
  auth.users = async () => [{ id: 'occupied', email: email.toLowerCase() }];
  auth.request = async (method, path) => {
    assert.deepEqual([method, path], ['GET', '/api/me']);
    return { id: 'different' };
  };
  await assert.rejects(auth.getOrCreateUser(discordId, 'First_Player', null, secret), /Владелец.*не подтверждён/);
  auth.user = async id => ({ id, email: oldEmail });
  assert.deepEqual(await auth.getOrCreateUser(discordId, 'First_Player', 'linked', null), {
    id: 'linked', email: oldEmail,
  });
});

const createdAt = '2026-12-20T05:00:00.012999Z';
const setupUpdatedAt = '2026-12-20T05:00:00.013001Z';

test('credentials renew the link for an unchanged legacy account and use the lifetime returned by Minecrauth', async () => {
  const auth = provider();
  auth.publicUrl = 'https://auth.example.invalid';
  auth.user = async () => ({ id: 'existing', email, created_at: createdAt, updated_at: setupUpdatedAt });
  let issued = 0;
  auth.request = async (method, path) => {
    assert.deepEqual([method, path], ['POST', '/admin/users/existing/reset-token']);
    return { resetUrl: `${auth.publicUrl}/reset?token=fixture-${++issued}`, expiresInSeconds: 86400 };
  };
  const before = Math.floor(Date.now() / 1000);
  const initial = await auth.claim('existing', null);
  const renewed = await auth.claim('existing', setupUpdatedAt);
  const after = Math.floor(Date.now() / 1000);
  assert.notEqual(renewed.url, initial.url);
  assert.equal(renewed.email, email);
  assert.ok(renewed.expiresAt >= before + 86400 && renewed.expiresAt <= after + 86400);
});

test('credentials do not issue a reset link after setup or for an adopted account', async () => {
  const auth = provider();
  const unchanged = { id: 'existing', created_at: createdAt, updated_at: setupUpdatedAt };
  auth.request = async () => assert.fail('A reset token would replace a configured password');

  auth.user = async () => ({ ...unchanged, updated_at: '2026-12-20T05:02:00Z' });
  assert.equal(await auth.claim('existing', setupUpdatedAt), null);
  assert.equal(await auth.claim('existing', null), null);

  auth.user = async () => ({ ...unchanged, game_password_set: true });
  assert.equal(await auth.claim('existing', setupUpdatedAt), null);

  auth.user = async () => unchanged;
  assert.equal(await auth.claim('existing', ''), null);
});

test('password recovery issues a link after setup and identifies a separate game password', async () => {
  const auth = provider();
  auth.publicUrl = 'https://auth.example.invalid';
  auth.user = async () => ({ id: 'existing', email, game_password_set: true, updated_at: '2026-12-20T05:02:00Z' });
  const resetUrl = `${auth.publicUrl}/reset?token=fixture`;
  auth.request = async (method, path) => {
    assert.deepEqual([method, path], ['POST', '/admin/users/existing/reset-token']);
    return { resetUrl };
  };

  assert.equal(await auth.claim('existing', setupUpdatedAt), null);
  assert.deepEqual(await auth.resetPassword('existing'), {
    email, url: resetUrl, expiresAt: null, hasGamePassword: true,
  });
});

test('password recovery rejects missing, mismatched, blocked, and privileged accounts', async () => {
  const auth = provider();
  auth.request = async () => assert.fail('A reset token must not be issued for this account');

  for (const account of [null, { id: 'other' }, { id: 'existing', blocked: true }, { id: 'existing', is_admin: true }]) {
    auth.user = async () => account;
    await assert.rejects(auth.resetPassword('existing'), /недоступны/);
  }
});
