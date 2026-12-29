/** Test-only program: `testSignupWriter.ts <data dir> <n>` adds n logins to the accounts file, one write each (signupStore.test.ts). */
import { updateSignup } from './signupStore';
import { T0 } from './testSignup';

const [dataDir, n] = process.argv.slice(2);
for (let i = 0; i < Number(n); i++) await updateSignup({ dataDir, lockTimeoutMs: 60_000 }, (d) => void d.deleted.push({ login: `theirs-${i}`, deletedAt: T0, quotaGb: 5 }));
