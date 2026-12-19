import { ChannelType } from 'discord.js';
import { FORUM_ID, InputError } from './identity.js';

function isApplication(channel) {
  return channel?.isThread() && channel.parentId === FORUM_ID;
}

export async function approvalThread(guild, channel, playerId, threadId) {
  if (threadId) {
    const thread = await guild.channels.fetch(threadId, { force: true });
    if (!isApplication(thread) || thread.ownerId !== playerId) {
      throw new InputError('Не удалось подтвердить публикацию выбранного игрока. Повторите /approve.');
    }
    return thread;
  }
  if (isApplication(channel)) {
    if (channel.ownerId !== playerId) throw new InputError('Выбранный игрок должен быть автором публикации.');
    return channel;
  }

  const forum = await guild.channels.fetch(FORUM_ID);
  if (forum?.type !== ChannelType.GuildForum) throw new InputError('Форум «анкеты-персонажей» недоступен боту.');

  const matches = new Map();
  const collect = threads => {
    for (const thread of threads.values()) {
      if (thread.ownerId === playerId) matches.set(thread.id, thread);
      if (matches.size > 1) {
        throw new InputError('У игрока несколько публикаций. Запустите /approve в нужной анкете.');
      }
    }
  };
  collect((await forum.threads.fetchActive(false)).threads);

  let before;
  for (;;) {
    const page = await forum.threads.fetchArchived({ limit: 100, before }, false);
    collect(page.threads);
    if (!page.hasMore) break;
    const previous = before;
    before = page.threads.last()?.archiveTimestamp;
    if (!before || before === previous) {
      throw new InputError('Discord не вернул все архивные анкеты. Запустите /approve в нужной публикации.');
    }
  }
  const match = matches.values().next().value;
  if (!match) throw new InputError('У выбранного игрока нет публикации в форуме «анкеты-персонажей».');
  return match;
}
