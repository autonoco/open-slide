import assert from 'node:assert/strict';
import test from 'node:test';
import { editorPublisher } from './hosted-editor-publisher.mjs';

test('builds before provisioning stay local and concurrent opens share the latest upload', async () => {
  const calls = [];
  const publisher = editorPublisher(async (asset, bytes) => calls.push([asset, bytes.toString()]));
  await publisher.stage('old');
  const tag = await publisher.stage('latest');
  assert.equal(calls.length, 0);
  await Promise.all([publisher.open(), publisher.open()]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'latest');
  assert.ok(tag.includes(calls[0][0]));
  await publisher.stage('latest');
  assert.equal(calls.length, 1);
  assert.notEqual(await publisher.stage('changed'), tag);
  assert.equal(calls.length, 2);
});

test('a visit before Vite finishes makes the build await publication and surface errors', async () => {
  const publisher = editorPublisher(async () => {
    throw new Error('denied');
  });
  await publisher.open();
  await assert.rejects(publisher.stage('entry'), /denied/);
  await assert.rejects(publisher.open(), /denied/);
});
