export function config(env = process.env) {
  const required = key => {
    if (!env[key]?.trim()) throw new Error(`Укажите ${key}.`);
    return env[key].trim();
  };
  const origin = (key, https = false) => {
    const url = new URL(required(key));
    if (url.username || url.password || url.origin === 'null' ||
        !['http:', 'https:'].includes(url.protocol) || (https && url.protocol !== 'https:') ||
        url.pathname !== '/' || url.search || url.hash) {
      throw new Error(`Укажите допустимый адрес ${key} без пути и параметров.`);
    }
    return url.origin;
  };
  const prefix = (key, fallback) => {
    const value = env[key] || fallback;
    if (!/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(value)) throw new Error(`Некорректный ${key}.`);
    return value;
  };
  const minecraft = label => {
    if (env[`${label}_SYNC`] !== 'true') return null;
    const port = Number(required(`${label}_RCON_PORT`));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Некорректный порт ${label}.`);
    return {
      label,
      port,
      operatorSync: env[`${label}_OP_SYNC`] === 'true',
      path: required(`${label}_SERVER_DIR`),
      host: required(`${label}_RCON_HOST`),
      password: required(`${label}_RCON_PASSWORD`),
    };
  };
  const guildId = required('DISCORD_GUILD_ID');
  if (!/^\d{17,20}$/.test(guildId)) throw new Error('Некорректный DISCORD_GUILD_ID.');
  const configuredLoginDomain = env.MINECRAUTH_LOGIN_DOMAIN?.trim().toLowerCase();
  const loginDomain = !configuredLoginDomain || configuredLoginDomain === 'lisyansk.invalid'
    ? 'lisyansk.xyz' : configuredLoginDomain;
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(loginDomain)) throw new Error('Некорректный домен игровых логинов.');
  return {
    token: required('DISCORD_TOKEN'),
    guildId,
    staffLogWebhook: env.STAFF_LOG_WEBHOOK || null,
    database: env.BOT_DB_PATH || 'data/bot.sqlite',
    migration: required('MIGRATION_FILE'),
    main: minecraft('MAIN'),
    test: minecraft('TEST'),
    auth: {
      baseUrl: origin('MINECRAUTH_INTERNAL_URL'),
      publicUrl: origin('MINECRAUTH_PUBLIC_URL', true),
      adminPrefix: prefix('MINECRAUTH_ADMIN_PREFIX', '/admin'),
      apiPrefix: prefix('MINECRAUTH_API_PREFIX', '/api'),
      yggdrasilPrefix: prefix('MINECRAUTH_YGGDRASIL_PREFIX', '/authlib-injector'),
      adminEmail: required('MINECRAUTH_ADMIN_EMAIL'),
      adminPassword: required('MINECRAUTH_ADMIN_PASSWORD'),
      loginDomain,
    },
  };
}
