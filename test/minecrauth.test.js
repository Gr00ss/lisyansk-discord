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

test('the legacy default uses the configured project domain for new game logins', () => {
  const env = {
    DISCORD_GUILD_ID: discordId,
    DISCORD_TOKEN: 'test',
    MIGRATION_FILE: 'migration.json',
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

test('credentials use the reset-link lifetime returned by Minecrauth', async () => {
  const auth = provider();
  auth.publicUrl = 'https://auth.example.invalid';
  auth.user = async () => ({ id: 'existing', email });
  auth.request = async () => ({
    resetUrl: 'https://auth.example.invalid/reset?token=fixture',
    expiresInSeconds: 86400,
  });
  const before = Math.floor(Date.now() / 1000);
  const { expiresAt } = await auth.claim('existing');
  const after = Math.floor(Date.now() / 1000);
  assert.ok(expiresAt >= before + 86400 && expiresAt <= after + 86400);
});
