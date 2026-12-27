import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Millis, ok, type Snowflake } from '../core/index.ts';
import { openStore } from '../store/index.ts';
import { dataFolder } from '../testing/data-folder.ts';
import { createIdentity } from './index.ts';

const ann = '3' as Snowflake;
const bob = '4' as Snowflake;

test('erasing a person ends their sessions and nobody else\'s', async (t) => {
  const folder = dataFolder(t);
  const opened = openStore(folder.path);
  assert.ok(opened.ok);
  const store = opened.value;
  folder.closeFirst(() => store.close());
  let who = ann;
  const identity = createIdentity({
    discord: { applicationId: () => '900' as Snowflake, signIn: async () => ok({ userId: who, guildIds: [] }) },
    store, log: () => {}, publicUrl: 'http://localhost', clientSecret: 'x', now: () => 1000 as Millis,
  });
  const signIn = async (user: Snowflake) => {
    who = user;
    const { redirectTo, stateCookie } = identity.beginSignIn('/');
    const done = await identity.completeSignIn('code', new URL(redirectTo).searchParams.get('state') ?? '', stateCookie);
    assert.ok(done.ok);
    return done.value.token;
  };
  const [anns, bobs] = [await signIn(ann), await signIn(bob)];
  store.transaction((tx) => identity.eraseMember(tx, ann));
  assert.deepEqual([identity.session(anns), identity.session(bobs)?.userId], [null, bob]);
});
