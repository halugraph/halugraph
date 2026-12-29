/**
 * A featured work of somebody who signed up, through a damaged accounts file (spec §13.3 Sign-up with a CD-Key, §13.16): while the
 * gateway cannot tell who signed up the work is not shown, but its pin stays, however long the repair takes.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { seedAccount } from '../auth/testSignup';
import { signupFile } from '../auth/signupStore';
import { signupConfig } from '../config';
import { createProject, eventually, makeFakeBuilds, startCloudHarness, type CloudHarness } from '../testing/harness';

const PW = 'a long password';

describe.skipIf(process.platform === 'win32')('a pin of a signed-up person — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness<null>;
  let tmp: string;
  let offset = 0;
  const savedHome = process.env.HALUGRAPH_HOME;
  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg signup pin-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    h = await startCloudHarness({
      auth: 'password',
      users: [{ id: 1, login: 'alice', password: 'alice password' }],
      admins: ['alice'],
      config: { signup: signupConfig() },
      clock: { now: () => Date.now() + offset },
      featuredSweepIntervalMs: 200,
      ...(await makeFakeBuilds(tmp)),
    });
    await seedAccount(h.dataDir, 'bob', PW);
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
  }, 60_000);

  it('survives a gateway start with a damaged signup.json, and a repair after the sweep’s grace', async () => {
    const bob = await h.signIn('bob', PW);
    const project = await createProject(bob, 'waves');
    const { id } = (await h.gateway.deps.users.byLogin('bob'))!;
    const sites = () => h.gateway.deps.sites!;
    const st = await sites().stage(id, project.id);
    await st.add('index.html', 1, (async function* () { yield Buffer.from('x'); })());
    await st.seal({ slug: 'waves', compile: '20261009-100000', skipped: 0 });
    await st.commit({ epoch: sites().ofUser(id).epoch, makeDefault: false, stillValid: async () => true });
    await sites().pin!({ userId: id, projectId: project.id, by: 'alice', max: 50 });
    const apex = async () => (await h.request({ host: h.apexHost(), path: '/' })).status;
    await eventually(async () => expect(await apex()).toBe(200));

    const good = fs.readFileSync(signupFile(h.dataDir));
    fs.writeFileSync(signupFile(h.dataDir), '{broken');
    await h.restartGateway();
    const settled = () => new Promise((r) => setTimeout(r, 1_000)); // several sweeps
    await settled();
    expect(await apex()).not.toBe(200);
    offset += 11 * 60_000;
    await settled();
    expect(sites().featured!()).toMatchObject({ state: 'ok', pins: [{ userId: id, projectId: project.id }] });

    fs.writeFileSync(signupFile(h.dataDir), good);
    await h.restartGateway();
    await eventually(async () => expect(await apex()).toBe(200));
    expect((await h.tryPassword('bob', PW)).status).toBe(200);
  }, 90_000);
});
