import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelType, Collection } from 'discord.js';
import { approvalThread } from '../src/applications.js';
import { FORUM_ID } from '../src/identity.js';

const applicant = 'applicant';
const post = (id, ownerId = applicant, archiveTimestamp = 0) => ({
  id, ownerId, archiveTimestamp, parentId: FORUM_ID, isThread: () => true,
});
const collection = (...threads) => new Collection(threads.map(thread => [thread.id, thread]));

test('approval from an application requires the selected user to own that post', async () => {
  const thread = post('current');
  assert.equal(await approvalThread({}, thread, applicant), thread);
  await assert.rejects(approvalThread({}, thread, 'other'), /автором публикации/);
});

test('approval from another channel searches active and paginated archived forum posts', async () => {
  const target = post('archived-2', applicant, 1000);
  const forum = {
    type: ChannelType.GuildForum,
    threads: {
      fetchActive: async () => ({ threads: collection(post('active', 'other')) }),
      fetchArchived: async ({ before }) => before === undefined
        ? { threads: collection(post('archived-1', 'other', 2000)), hasMore: true }
        : { threads: collection(target), hasMore: false },
    },
  };
  const guild = { channels: { fetch: async id => { assert.equal(id, FORUM_ID); return forum; } } };
  assert.equal(await approvalThread(guild, null, applicant), target);
});

test('approval from another channel refuses to guess between multiple or missing posts', async () => {
  const forum = {
    type: ChannelType.GuildForum,
    threads: {
      fetchActive: async () => ({ threads: collection(post('active')) }),
      fetchArchived: async () => ({ threads: collection(post('archived')), hasMore: false }),
    },
  };
  const guild = { channels: { fetch: async () => forum } };
  await assert.rejects(approvalThread(guild, null, applicant), /несколько публикаций/);
  await assert.rejects(approvalThread(guild, null, 'other'), /нет публикации/);
});

test('the profile confirmation uses its original application even from another channel', async () => {
  const target = post('original');
  const guild = { channels: { fetch: async id => { assert.equal(id, target.id); return target; } } };
  assert.equal(await approvalThread(guild, null, applicant, target.id), target);
  await assert.rejects(approvalThread(guild, null, 'other', target.id), /подтвердить публикацию/);
});
