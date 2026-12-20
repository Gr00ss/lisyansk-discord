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
import { FORUM_ID, InputError, PLAYER_ROLE, RELEASE_URL, STAFF_LOG_CHANNEL_ID, STAFF_ROLES, isStaff, playerName } from './identity.js';
import { Minecrauth } from './minecrauth.js';
import { Minecraft } from './minecraft.js';
import { DISCORD_AUDIT_TITLES, Store } from './store.js';

const settings = config();
await mkdir(dirname(settings.database), { recursive: true, mode: 0o700 });
const store = new Store(settings.database);
const auth = new Minecrauth(settings.auth);
const main = settings.main && new Minecraft(settings.main);
const test = settings.test && new Minecraft(settings.test);
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
const noMentions = { parse: [] };
const reported = new Map();
const healthFile = join(tmpdir(), 'lisyansk-bot-ready');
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

const access = new Access({ store, auth, main, test, discord });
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
  const items = store.pendingDiscordAudit();
  if (!items.length) return;
  let channel;
  try {
    channel = await guild.channels.fetch(STAFF_LOG_CHANNEL_ID);
  } catch (error) {
    throw new Error(`Не удалось открыть канал ${STAFF_LOG_CHANNEL_ID}. ${safeError(error)}`);
  }
  if (!channel?.isSendable()) throw new Error('Канал журнала недоступен для отправки сообщений.');

  for (const item of items) {
    const summary = [`**${DISCORD_AUDIT_TITLES[item.action]}**`, `<@${item.target_id}>`];
    if (item.name) summary.push(`\`${item.name}\``);
    if (item.actor_id) summary.push(`модератор <@${item.actor_id}>`);
    summary.push(`<t:${Math.floor(item.time_ms / 1000)}:f>`, `#${item.id}`);
    const details = item.reason ? `\n${escapeMarkdown(item.reason.slice(0, 500))}` : '';
    try {
      await channel.send({
        content: summary.join(' · ') + details,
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
const helpCommand = slash('help', 'Показать команды бота и примеры использования');
const commands = [
  targetOption(slash('approve', 'Одобрить анкету игрока для основного сервера')).addStringOption(option =>
    option.setName('логин').setDescription('Игровой ник Minecraft на латинице')
      .setMinLength(3).setMaxLength(16).setRequired(true)),
  targetOption(slash('changeuuid', 'Изменить UUID игрового профиля в Minecrauth')).addStringOption(option =>
    option.setName('uuid').setDescription('Новый UUID игрового профиля').setMinLength(32).setMaxLength(36).setRequired(true)),
  reasonOption(targetOption(slash('revoke', 'Отозвать доступ к основному серверу')).addIntegerOption(option =>
    option.setName('дни').setDescription('Срок отзыва. Без срока отзыв бессрочный.').setMinValue(1).setMaxValue(3650))),
  targetOption(slash('restore', 'Вернуть отозванный доступ к основному серверу')),
  targetIdOption(targetOption(reasonOption(slash('ban', 'Заблокировать аккаунт на проекте'), true), false)),
  targetIdOption(targetOption(reasonOption(slash('unban', 'Снять бан проекта')), false)),
  credentialsCommand.toJSON(),
  helpCommand.toJSON(),
];

function commandHelp(staff) {
  const lines = [
    '**Команды игрока**',
    '`/help` — показать эту справку.',
    '`/credentials` — получить новую ссылку для первой установки пароля после одобрения анкеты. Откройте личку бота или вызовите команду на сервере Discord.',
    '`/resetpassword` — заменить уже установленный пароль Minecrauth по одноразовой ссылке. Вызовите в личке бота.',
    '',
    `Для получения доступа создайте анкету в <#${FORUM_ID}> и укажите точный ник Minecraft с учётом регистра.`,
  ];
  if (staff) lines.push(
    '',
    '**Команды администрации на сервере Discord**',
    '`/approve игрок:@Игрок логин:Player_123` — одобрить анкету и выдать доступ. Если у игрока несколько анкет, запустите команду в нужной публикации.',
    '`/changeuuid игрок:@Игрок uuid:12345678-1234-4234-8234-1234567890ab` — исправить UUID игрового профиля в Minecrauth.',
    '`/revoke игрок:@Игрок дни:7 причина:Нарушение правил` — отозвать доступ к основному серверу. Без `дни` отзыв бессрочный. Причина необязательна.',
    '`/restore игрок:@Игрок` — вернуть доступ после `/revoke`.',
    '`/ban игрок:@Игрок причина:Нарушение правил` — заблокировать аккаунт на проекте. Причина обязательна.',
    '`/unban игрок:@Игрок` — снять бан проекта.',
    'Для `/ban` и `/unban` можно указать `discord-id` вместо выбора игрока, например если он вышел с сервера.',
  );
  return lines.join('\n');
}

function accountModal(interaction, id, name, threadId) {
  return new ModalBuilder()
    .setCustomId(`bind:main:${id}:${interaction.user.id}:${playerName(name)}:${threadId}`)
    .setTitle('Проверка аккаунта Minecrauth')
    .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('account').setLabel('ID существующего аккаунта Minecrauth').setMaxLength(80)
      .setStyle(TextInputStyle.Short).setRequired(true)));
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
  const privateCommand = botDm && interaction.isChatInputCommand() &&
    ['credentials', 'resetpassword', 'help'].includes(interaction.commandName);
  if (!guild || (interaction.guildId !== settings.guildId && !privateCommand)) return;
  if (interaction.isButton() && interaction.customId.startsWith('approve-details:')) {
    const [, threadId, id, initiator, name] = interaction.customId.split(':');
    if (!isStaff(interaction.member) || initiator !== interaction.user.id || !threadId) {
      throw new InputError('Запустите /approve заново для выбранного игрока.');
    }
    await interaction.showModal(accountModal(interaction, id, name, threadId));
    return;
  }
  if (!interaction.isChatInputCommand() && !interaction.isModalSubmit()) return;
  if (interaction.isModalSubmit() && !interaction.customId.startsWith('bind:main:')) return;
  const command = interaction.commandName;
  if (command === 'resetpassword' && !botDm) throw new InputError('Запустите /resetpassword в личных сообщениях бота.');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (command === 'help') {
    const actor = await member(interaction.user.id);
    await interaction.editReply({ content: commandHelp(isStaff(actor)), allowedMentions: noMentions });
    return;
  }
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
    if (command === 'changeuuid') {
      const id = interaction.options.getUser('игрок', true).id;
      const target = await member(id);
      if (!target || target.user.bot) throw new InputError('Выберите игрока на Discord-сервере проекта.');
      const result = await access.changeUuid(id, actor.id, interaction.options.getString('uuid', true));
      const done = await sync(id, target);
      const status = result.changed ? 'UUID изменён в Minecrauth' : 'Этот UUID уже установлен в Minecrauth';
      await interaction.editReply(`${status}: \`${result.uuid}\`. ` +
        (done ? 'Синхронизация завершена.' : 'Синхронизация будет повторена автоматически.'));
      return;
    }
    if (command === 'approve' || interaction.isModalSubmit()) {
      const direct = command === 'approve';
      const [, , modalPlayerId, initiator, encodedName, modalThreadId] = interaction.customId?.split(':') ?? [];
      if (!direct && (initiator !== actor.id || !encodedName || !modalThreadId)) {
        throw new InputError('Откройте форму заново.');
      }
      const id = direct ? interaction.options.getUser('игрок', true).id : modalPlayerId;
      const target = await member(id);
      if (!target || target.user.bot) throw new InputError('Автор должен быть участником Discord-сервера.');
      const name = playerName(direct ? interaction.options.getString('логин', true) : encodedName);
      const thread = await approvalThread(guild, interaction.channel, id, direct ? null : modalThreadId);
      try {
        await access.approve({
          member: target, actor: actor.id, threadId: thread.id, name,
          accountId: direct ? null : interaction.fields.getTextInputValue('account').trim() || null,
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
      const link = store.link(id);
      const reason = reported.get(id) ?? reported.get(main?.label);
      const result = link?.synced ? 'Доступ подтверждён.' :
        main ? `Заявка сохранена. ${link?.state === 'provisioning' ? 'Проверка игрового профиля' : 'Выдача доступа'} ещё не завершена.${reason ? ` ${reason}` : ''}` :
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
    for (const command of [credentialsCommand, resetPasswordCommand, helpCommand]) {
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
