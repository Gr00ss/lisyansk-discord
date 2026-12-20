import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ActionRowBuilder, ApplicationIntegrationType, ButtonBuilder, ButtonStyle, Client, escapeMarkdown, Events,
  GatewayIntentBits, InteractionContextType, MessageFlags, ModalBuilder, SlashCommandBuilder,
  TextInputBuilder, TextInputStyle,
} from 'discord.js';
import { Access, ApprovalDetailsRequired } from './access.js';
import { approvalThread } from './applications.js';
import { config } from './config.js';
import { FORUM_ID, InputError, PLAYER_ROLE, RELEASE_URL, STAFF_LOG_CHANNEL_ID, STAFF_ROLES, isStaff, playerName, uuid } from './identity.js';
import { readJson } from './migration.js';
import { Minecrauth } from './minecrauth.js';
import { Minecraft } from './minecraft.js';
import { Store } from './store.js';

const settings = config();
const { profiles: migration } = await readJson(settings.migration);
if (!Array.isArray(migration) || migration.some(item => uuid(item.uuid) !== item.uuid ||
    !Array.isArray(item.aliases) || !item.aliases.length || item.aliases.some(name => typeof name !== 'string'))) {
  throw new Error('Проверьте файл MIGRATION_FILE.');
}
await mkdir(dirname(settings.database), { recursive: true, mode: 0o700 });
const store = new Store(settings.database);
const auth = new Minecrauth(settings.auth);
const main = settings.main && new Minecraft(settings.main);
const test = settings.test && new Minecraft(settings.test);
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
const noMentions = { parse: [] };
const reported = new Map();
const healthFile = join(tmpdir(), 'lisyansk-bot-ready');
const auditTitles = {
  bot_started: 'Бот запущен',
  approve_requested: 'Анкета одобрена',
  staff_link_requested: 'Запрошена привязка администратора',
  profile_verified: 'Игровой профиль подтверждён',
  access_synced: 'Игровой доступ выдан',
  credentials_dm: 'Данные для входа отправлены в ЛС',
  credentials_dm_closed: 'ЛС закрыты',
  credentials_renewed: 'Обновлена ссылка для установки пароля',
  password_reset_requested: 'Запрошено восстановление пароля',
  deleted_account_recovery: 'Восстановление удалённого аккаунта',
  missing_profile_restored: 'Игровой профиль восстановлен с прежним UUID',
  operator_synced: 'Изменены права оператора',
  suspend: 'Временный отзыв доступа',
  revoke: 'Доступ отозван',
  restore: 'Доступ восстановлен',
  ban: 'Бан проекта',
  unban: 'Бан снят',
  profile_purged: 'Заблокированный аккаунт удалён',
  sync_error: 'Ошибка синхронизации',
};
let guild;
let queue = Promise.resolve();

function serialized(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

function safeError(error) {
  if (error?.code) return `Ошибка операции (код ${error.code}).`;
  if (error instanceof InputError || error?.constructor === Error) return error.message;
  return 'Ошибка операции бота.';
}

function report(id, error) {
  const reason = safeError(error);
  if (reported.get(id) === reason) return;
  reported.set(id, reason);
  console.error(`Синхронизация ${id}: ${reason}`);
  store.audit('sync_error', null, id, reason);
}

async function member(id) {
  try {
    return await guild.members.fetch({ user: id, force: true });
  } catch (error) {
    if (error.code === 10007) return null;
    throw error;
  }
}

async function credentials(link, renewal = false) {
  const claim = await auth.claim(link.account_id, link.setup_account_updated_at);
  if (!claim) return null;
  const login = escapeMarkdown(claim.email.replace(/@lisyansk\.xyz$/i, ''));
  const loginLine = `Ваш логин для авторизации в лаунчере: **${login}**`;
  const expiry = claim.expiresAt ? `до <t:${claim.expiresAt}:f>` : 'до часа';
  return {
    content: renewal
      ? `${loginLine}\nСгенерирована новая ссылка для установки пароля: <${claim.url}>`
      : `${loginLine}\nНастройте пароль по одноразовой ссылке (действует ${expiry}): <${claim.url}>\n` +
        `Скачать лаунчер: <${RELEASE_URL}>\n` +
        'Если ссылка просрочилась, напишите мне `/credentials`',
    allowedMentions: noMentions,
    flags: MessageFlags.SuppressEmbeds,
  };
}

const discord = {
  async playerRole(target, enabled) {
    if (!target || target.roles.cache.has(PLAYER_ROLE) === enabled) return;
    try {
      if (enabled) await target.roles.add(PLAYER_ROLE);
      else await target.roles.remove(PLAYER_ROLE);
    } catch (error) {
      if ([50001, 50013].includes(error.code)) {
        throw new InputError('Discord отклонил изменение роли «Игрок Лисянска». Проверьте право «Управлять ролями» и порядок ролей.');
      }
      throw error;
    }
  },
  async sendCredentials(target, link) {
    const message = await credentials(link);
    if (!message) return;
    try {
      await target.send(message);
      store.audit('credentials_dm', null, target.id);
    } catch (error) {
      if (error.code !== 50007) throw error;
      store.audit('credentials_dm_closed', null, target.id);
    }
  },
  async approved(link) {
    if (!link.thread_id) return;
    let thread;
    try {
      thread = await guild.channels.fetch(link.thread_id);
    } catch (error) {
      if (error.code === 10003) return;
      throw error;
    }
    if (!thread?.isThread() || thread.parentId !== FORUM_ID || thread.ownerId !== link.discord_id) return;
    if (thread.archived && thread.locked) return;
    const messages = await thread.messages.fetch({ limit: 50 });
    const marker = `Анкета ${link.thread_id}`;
    const previous = messages.find(message => message.author.id === client.user.id &&
      message.embeds.some(embed => embed.footer?.text === marker));
    const data = {
      embeds: [{
        title: 'Одобрено',
        description: 'Доступ к основному серверу выдан. Данные для входа в ЛС или через `/credentials`.',
        color: 0x419273,
        footer: { text: marker },
      }],
      allowedMentions: noMentions,
    };
    if (previous) await previous.edit(data);
    else await thread.send(data);
  },
};

const access = new Access({ store, auth, main, test, migration, discord });
const minecraft = [main, test].filter(Boolean);

async function sync(id, target, options) {
  try {
    await access.sync(id, target, options);
    reported.delete(id);
    return true;
  } catch (error) {
    if (!minecraft.some(server => server.availabilityError === error)) report(id, error);
    return false;
  }
}

async function reconcile() {
  await Promise.all(minecraft.map(async server => {
    try {
      await server.probe();
      if (reported.delete(server.label)) console.log(`${server.label}: соединение с Minecraft восстановлено.`);
    } catch (error) {
      report(server.label, error);
    }
  }));
  // Discord sends the final member chunk or fails the fetch. Only a completed
  // snapshot can authorize removing entries from the test allowlist.
  const members = await guild.members.fetch({ time: 30_000 });
  const ids = store.all(`SELECT discord_id FROM links UNION
    SELECT discord_id FROM bans WHERE state <> 'purged'`);
  for (const { discord_id: id } of ids) {
    const ban = store.ban(id);
    const target = ban?.state === 'banned' && ban.delete_at <= Date.now()
      ? await member(id) : members.get(id) ?? null;
    await sync(id, target);
  }
  if (test && !test.availabilityError) {
    try {
      const eligibleUuids = new Set(store.all("SELECT discord_id, player_uuid FROM links WHERE state <> 'provisioning'")
        .filter(link => isStaff(members.get(link.discord_id))).map(link => link.player_uuid));
      for (const entry of await test.whitelist()) {
        if (!eligibleUuids.has(entry.uuid)) await test.change({ player_uuid: entry.uuid, name: entry.name }, false, auth);
      }
      if ((await test.profiles('ops.json')).some(entry => !eligibleUuids.has(entry.uuid))) {
        throw new Error('TEST: в ops.json есть профили без разрешённой роли Discord.');
      }
      reported.delete('test');
    } catch (error) {
      report('test', error);
    }
  }
}

async function deliverAudit() {
  const items = store.all(`SELECT audit.*, links.name FROM audit
    LEFT JOIN links ON links.discord_id = audit.target_id
    WHERE audit.delivered = 0 ORDER BY audit.id LIMIT 25`);
  if (!items.length) return;
  let channel;
  try {
    channel = await guild.channels.fetch(STAFF_LOG_CHANNEL_ID);
  } catch (error) {
    throw new Error(`Не удалось открыть канал ${STAFF_LOG_CHANNEL_ID}. ${safeError(error)}`);
  }
  if (!channel?.isSendable()) throw new Error('Канал журнала недоступен для отправки сообщений.');

  for (const item of items) {
    const target = /^\d{17,20}$/.test(item.target_id) ? `<@${item.target_id}>` : escapeMarkdown(item.target_id);
    const description = [`**${auditTitles[item.action] ?? 'Действие бота'}** · <t:${Math.floor(item.time_ms / 1000)}:f> · #${item.id}`,
      `**${target.startsWith('<@') ? 'Участник' : 'Компонент'}:** ${target}`];
    if (item.name) description.push(`**Ник Minecraft:** \`${item.name}\``);
    if (item.actor_id) description.push(`**Модератор:** <@${item.actor_id}>`);
    if (item.reason) description.push(`**Подробности:** ${escapeMarkdown(item.reason.slice(0, 500))}`);
    try {
      await channel.send({
        content: description.join('\n'),
        allowedMentions: noMentions,
        flags: MessageFlags.SuppressEmbeds,
        nonce: `audit-${item.id}`,
        enforceNonce: true,
      });
    } catch (error) {
      throw new Error(`Не удалось отправить запись #${item.id} в канал ${STAFF_LOG_CHANNEL_ID}. ${safeError(error)}`);
    }
    store.run('UPDATE audit SET delivered = 1 WHERE id = ?', item.id);
  }
  return items.length;
}

const slash = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description);
const targetOption = (command, required = true) => command.addUserOption(option =>
  option.setName('игрок').setDescription('Участник Discord').setRequired(required));
const targetIdOption = command => command.addStringOption(option =>
  option.setName('discord-id').setDescription('ID аккаунта, в том числе после выхода из Discord'));
const reasonOption = (command, required = false) => command.addStringOption(option =>
  option.setName('причина').setDescription('Причина для журнала модерации').setMaxLength(300).setRequired(required));
const credentialsCommand = slash('credentials', 'Обновить ссылку для установки пароля');
const resetPasswordCommand = slash('resetpassword', 'Получить ссылку для изменения пароля');
const commands = [
  targetOption(slash('approve', 'Одобрить анкету игрока для основного сервера')).addStringOption(option =>
    option.setName('логин').setDescription('Игровой ник Minecraft на латинице')
      .setMinLength(3).setMaxLength(16).setRequired(true)),
  targetOption(slash('link-staff', 'Привязать профиль администратора для тестового сервера')),
  reasonOption(targetOption(slash('revoke', 'Отозвать доступ к основному серверу')).addIntegerOption(option =>
    option.setName('дни').setDescription('Срок отзыва. Без срока отзыв бессрочный.').setMinValue(1).setMaxValue(3650))),
  targetOption(slash('restore', 'Вернуть отозванный доступ к основному серверу')),
  targetIdOption(targetOption(reasonOption(slash('ban', 'Заблокировать аккаунт на проекте'), true), false)),
  targetIdOption(targetOption(reasonOption(slash('unban', 'Снять бан проекта')), false)),
  credentialsCommand.toJSON(),
];

function modal(interaction, id, scope, name = null, threadId = null) {
  const details = scope === 'main' ? `:${playerName(name)}:${threadId}` : '';
  const form = new ModalBuilder()
    .setCustomId(`bind:${scope}:${id}:${interaction.user.id}${details}`)
    .setTitle(scope === 'staff' ? 'Профиль администратора' : 'Проверка игрового профиля');
  const field = (key, label, max, required) => new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId(key).setLabel(label).setMaxLength(max)
      .setStyle(TextInputStyle.Short).setRequired(required));
  if (scope === 'staff') form.addComponents(field('name', 'Точный ник Minecraft', 16, true));
  form.addComponents(
    field('uuid', 'UUID для старого или существующего профиля', 36, false),
    field('account', 'ID существующего аккаунта Minecrauth', 80, false),
  );
  return form;
}

function targetId(interaction) {
  const selected = interaction.options.getUser('игрок')?.id;
  const raw = interaction.options.getString('discord-id')?.trim();
  if (Boolean(selected) === Boolean(raw) || (raw && !/^\d{17,20}$/.test(raw))) {
    throw new InputError('Выберите игрока или укажите один корректный Discord ID.');
  }
  return selected ?? raw;
}

async function handle(interaction) {
  const botDm = interaction.guildId === null && interaction.context === InteractionContextType.BotDM;
  const privatePasswordCommand = interaction.isChatInputCommand() &&
    ['credentials', 'resetpassword'].includes(interaction.commandName) && botDm;
  if (!guild || (interaction.guildId !== settings.guildId && !privatePasswordCommand)) return;
  if (interaction.isButton() && interaction.customId.startsWith('approve-details:')) {
    const [, threadId, id, initiator, name] = interaction.customId.split(':');
    if (!isStaff(interaction.member) || initiator !== interaction.user.id || !threadId) {
      throw new InputError('Запустите /approve заново для выбранного игрока.');
    }
    await interaction.showModal(modal(interaction, id, 'main', name, threadId));
    return;
  }
  if (!interaction.isChatInputCommand() && !interaction.isModalSubmit()) return;
  if (interaction.isModalSubmit() && !interaction.customId.startsWith('bind:')) return;
  const command = interaction.commandName;
  if (command === 'resetpassword' && !botDm) throw new InputError('Запустите /resetpassword в личных сообщениях бота.');
  if (command === 'link-staff') {
    if (!isStaff(interaction.member)) throw new InputError('Команда доступна администрации проекта.');
    const id = interaction.options.getUser('игрок', true).id;
    await interaction.showModal(modal(interaction, id, 'staff'));
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  return serialized(async () => {
    const actor = await member(interaction.user.id);
    if (command === 'credentials' || command === 'resetpassword') {
      const link = store.link(interaction.user.id);
      const staff = isStaff(actor);
      if (!actor || !link?.account_id || store.ban(actor.id) || link.state !== 'active' || (!staff && link.scope !== 'main')) {
        throw new InputError('Данные для входа доступны владельцу активного игрового аккаунта.');
      }
      if (link.read_only_account) {
        throw new InputError('Для этого профиля используй существующие данные входа Minecrauth.');
      }
      const missingPlayerRole = !staff && !actor.roles.cache.has(PLAYER_ROLE);
      if (command === 'resetpassword') {
        if (link.role_granted && missingPlayerRole) {
          throw new InputError('Данные для входа доступны владельцу активного игрового аккаунта.');
        }
        const reset = await auth.resetPassword(link.account_id);
        const expiry = reset.expiresAt ? ` (до <t:${reset.expiresAt}:f>)` : '';
        const gamePasswordNote = reset.hasGamePassword
          ? '\nЕсли используете отдельный игровой пароль, поменяйте его в настройках Minecrauth после входа.'
          : '';
        await interaction.editReply({
          content: `Одноразовая ссылка для изменения пароля${expiry}: <${reset.url}>${gamePasswordNote}`,
          allowedMentions: noMentions,
          flags: MessageFlags.SuppressEmbeds,
        });
        store.audit('password_reset_requested', null, link.discord_id);
        return;
      }
      if (!link.synced || missingPlayerRole) {
        throw new InputError('Аккаунт привязан, но выдача игрового доступа ещё не подтверждена.');
      }
      const message = await credentials(link, true);
      if (!message) throw new InputError('Вы уже задали пароль. Используйте его для входа в лаунчер.');
      await interaction.editReply(message);
      store.audit('credentials_renewed', null, link.discord_id);
      return;
    }
    if (!isStaff(actor)) throw new InputError('Команда доступна администрации проекта.');
    if (command === 'approve' || interaction.isModalSubmit()) {
      const direct = command === 'approve';
      const [, modalScope, modalPlayerId, initiator, encodedName, modalThreadId] = interaction.customId?.split(':') ?? [];
      if (!direct && (initiator !== actor.id || !['staff', 'main'].includes(modalScope) ||
          (modalScope === 'main' && !encodedName))) throw new InputError('Откройте форму заново.');
      const scope = direct ? 'main' : modalScope;
      const id = direct ? interaction.options.getUser('игрок', true).id : modalPlayerId;
      const target = await member(id);
      if (!target || target.user.bot) throw new InputError('Автор должен быть участником Discord-сервера.');
      const value = key => interaction.fields.getTextInputValue(key).trim() || null;
      const name = playerName(direct ? interaction.options.getString('логин', true) :
        scope === 'main' ? encodedName : value('name'));
      const thread = scope === 'main'
        ? await approvalThread(guild, interaction.channel, id, direct ? null : modalThreadId || interaction.channelId)
        : null;
      try {
        await access.approve({
          member: target, actor: actor.id, threadId: thread?.id ?? null, scope, name,
          selectedUuid: direct ? null : value('uuid'), accountId: direct ? null : value('account'),
        });
      } catch (error) {
        if (!direct || !(error instanceof ApprovalDetailsRequired)) throw error;
        const button = new ButtonBuilder()
          .setCustomId(`approve-details:${thread.id}:${id}:${actor.id}:${name}`)
          .setLabel('Уточнить профиль').setStyle(ButtonStyle.Secondary);
        await interaction.editReply({
          content: error.message, components: [new ActionRowBuilder().addComponents(button)],
        });
        return;
      }
      await sync(id, target);
      const serverEnabled = scope === 'main' ? main : test;
      const link = store.link(id);
      const reason = reported.get(id) ?? reported.get(serverEnabled?.label);
      const result = link?.synced ? 'Доступ подтверждён.' :
        serverEnabled ? `Заявка сохранена. ${link?.state === 'provisioning' ? 'Проверка игрового профиля' : 'Выдача доступа'} ещё не завершена.${reason ? ` ${reason}` : ''}` :
          'Заявка сохранена. Роль и допуск будут выданы после включения синхронизации сервера.';
      await interaction.editReply(result);
      return;
    }
    const id = targetId(interaction);
    const target = await member(id);
    if (isStaff(target)) throw new InputError('Команда не применяется к администраторам проекта.');
    if (target?.user.bot) throw new InputError('Выберите игровой аккаунт участника.');
    const reason = interaction.options.getString('причина')?.trim() || '';
    if (command === 'ban' && !reason) throw new InputError('Укажите причину бана.');
    if (['revoke', 'restore'].includes(command) && !main) {
      throw new InputError('Синхронизация основного сервера ещё выключена.');
    }
    if (command === 'ban') access.ban(id, actor.id, reason);
    if (command === 'unban') access.unban(id, actor.id, reason);
    if (command === 'restore') {
      if (!target) throw new InputError('Игрок должен вернуться на Discord-сервер проекта.');
      access.restore(id, actor.id);
    }
    if (command === 'revoke') access.revoke(id, actor.id, interaction.options.getInteger('дни'), reason);
    const done = await sync(id, target);
    let message = done ? 'Решение применено.' : 'Решение сохранено. Синхронизация будет повторена.';
    if (done && command === 'unban' && !store.link(id)) message = 'Бан снят. Для входа заново одобрите анкету. Старый UUID закреплён за игроком.';
    await interaction.editReply({ content: message, allowedMentions: noMentions });
  });
}

client.on(Events.InteractionCreate, interaction => {
  handle(interaction).catch(async error => {
    const content = safeError(error);
    if (!(error instanceof InputError)) console.error(content);
    try {
      if (interaction.deferred) await interaction.editReply({ content, allowedMentions: noMentions });
      else if (!interaction.replied && interaction.isRepliable()) {
        await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: noMentions });
      }
    } catch {
      console.error('Discord не принял ответ на команду.');
    }
  });
});

for (const event of [Events.GuildMemberAdd, Events.GuildMemberUpdate, Events.GuildMemberRemove]) {
  client.on(event, (previous, current = previous) => {
    if (current.guild.id !== settings.guildId || !guild) return;
    const roles = [PLAYER_ROLE, ...STAFF_ROLES];
    if (event === Events.GuildMemberUpdate && roles.every(role =>
      previous.roles.cache.has(role) === current.roles.cache.has(role))) return;
    serialized(async () => {
      if (store.link(current.id) || store.ban(current.id)) {
        const target = event === Events.GuildMemberRemove ? null : await member(current.id);
        await sync(current.id, target, { removeTestAccess: isStaff(previous) && !isStaff(target) });
      }
    }).catch(error => report(current.id, error));
  });
}

client.once(Events.ClientReady, async () => {
  try {
    guild = await client.guilds.fetch(settings.guildId);
    await auth.users();
    for (const command of [credentialsCommand, resetPasswordCommand]) {
      await client.application.commands.create(command.setContexts(InteractionContextType.BotDM)
        .setIntegrationTypes(ApplicationIntegrationType.GuildInstall));
    }
    await guild.commands.set(commands);
    console.log('Команды Discord зарегистрированы.');
    const heartbeat = async () => {
      if (client.isReady()) await writeFile(healthFile, String(Date.now()));
    };
    await heartbeat();
    setInterval(() => {
      void heartbeat().catch(error => report('healthcheck', error));
    }, 30_000).unref();
    const tick = async () => {
      try {
        await serialized(reconcile);
      } catch (error) {
        report('reconcile', error);
      } finally {
        setTimeout(() => { void tick(); }, 300_000).unref();
      }
    };
    void tick();
    store.audit('bot_started', null, 'Lisyansk AUTH');
    let lastAuditError;
    let auditConfirmed = false;
    const auditTick = async () => {
      try {
        if (await deliverAudit() && !auditConfirmed) {
          console.log(`Журнал Discord: сообщения доставлены в канал ${STAFF_LOG_CHANNEL_ID}.`);
          auditConfirmed = true;
        }
        lastAuditError = undefined;
      } catch (error) {
        const reason = safeError(error);
        if (reason !== lastAuditError) console.error(`Журнал Discord: ${reason}`);
        lastAuditError = reason;
      } finally {
        setTimeout(() => { void auditTick(); }, 10_000).unref();
      }
    };
    void auditTick();
  } catch (error) {
    console.error(safeError(error));
    client.destroy();
    process.exitCode = 1;
  }
});

for (const event of ['SIGINT', 'SIGTERM']) {
  process.once(event, () => {
    client.destroy();
    process.exit(0);
  });
}
await client.login(settings.token);
