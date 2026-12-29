/**
 * *(assistants, spec §13.19)* The words of the consent page and of the **Connected assistants** card. `docs/user/cloud.md` quotes them
 * (`src/ui/panels/docs/cloud.test.ts`). Pure.
 */
import type { CloudAssistant } from '../shared/cloudApi';
import { siteName } from './siteName';

/** "A program on this computer" within a sentence. */
const inside = (name: string, local?: true): string => (local ? name.charAt(0).toLowerCase() + name.slice(1) : name);

/** When a connection ends by itself, in days; the gateway's numbers (`store.ts`), compared by `cloud.test.ts`. */
export const CONNECTION_DAYS = { most: 90, unused: 30 } as const;

/** Claude; Claude and ChatGPT; Claude, ChatGPT and Perplexity. */
export function namesOf(assistants: readonly Pick<CloudAssistant, 'name'>[]): string {
  const names = [...new Set(assistants.map((a) => a.name))];
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export const PRIVACY_TEXT = {
  passed: "What your projects' agents write is passed to your assistant and its maker.",
  notes: () =>
    `While an assistant is connected, ${siteName()} keeps a short note per project outside your workspace: the last reply, the open question and how the build went. It is deleted after 7 days, or when you disconnect your last assistant.`,
  secrets: 'Never tell an assistant passwords or keys.',
} as const;

export const CONNECT_TEXT = {
  title: (name: string, local?: true) => `Connect ${inside(name, local)} to ${siteName()}?`,
  actsAs: 'It will act as',
  returnsTo: 'Afterwards you return to',
  can: 'It can',
  read: 'See your projects, what your agents say, their questions and builds',
  always: 'Always part of it',
  work: 'Open your projects, send work to your agents and answer their questions',
  workHint: 'Opening a project starts your workspace',
  cannot: 'It cannot delete, publish or push anything, open your files or a terminal, or see keys and passwords.',
  agentsCan: (name: string, local?: true) => `But your agents can do more than that, and they follow the messages ${inside(name, local)} sends.`,
  privacy: 'What happens to your texts',
  local: 'This is not an assistant on the web but a program on your own computer. Continue only if you started it yourself.',
  justAsked: (name: string, local?: true) => `Continue only if you just asked ${inside(name, local)} to connect.`,
  anyTime: `You can disconnect it in your account at any time. It ends by itself after ${CONNECTION_DAYS.most} days, or after ${CONNECTION_DAYS.unused} days without use.`,
  passwordNeeded: 'You signed in more than 10 minutes ago. Enter your password once more.',
  githubNeeded: 'You signed in more than 10 minutes ago. Sign in once more; then you come back here.',
  github: 'Sign in with GitHub',
  full: 'No more assistants can be connected to your account. Disconnect one there under Connected assistants (on a phone: Settings), then come back.',
  account: 'Open your account',
  again: 'Try again',
  cancel: 'Cancel',
  loading: 'Looking up the request…',
  ended: 'This request has ended',
  endedText: 'A request lasts 10 minutes, works once, and only in the browser and account it began with. If you just agreed, your account shows whether the assistant is connected, under Connected assistants (on a phone: Settings). Otherwise start again in your assistant.',
  agreed: (host: string) => `Taking you back to ${host}…`,
  agreedText: (name: string) => `${name} finishes the connection there. If nothing happens, close this window and look in ${name}.`,
  refused: 'Nothing was connected',
  refusedText: (host: string) => `Taking you back to ${host}…`,
  signedOut: 'You are signed out',
  signedOutText: (name: string) => `Nothing was connected. To use another account, start again in ${name} and sign in with that one.`,
  signedOutGoneText: 'The request had already ended. If somebody agreed to it, the assistant is listed in that account under Connected assistants (on a phone: Settings).',
  backTo: (host: string) => `Back to ${host}`,
  badRedirect: 'The way back is not the address this page named, so it was not opened. Nothing was sent.',
} as const;

/** The steps for adding the address, by our table's id; a link is the place the first step names. */
export const ADD_STEPS: Readonly<Record<string, { name: string; href: string; link: string; steps: readonly string[]; note: string }>> = {
  // https://claude.com/docs/connectors/custom/add-unlisted
  claude: {
    name: 'Claude',
    href: 'https://claude.ai/customize/connectors',
    link: 'claude.ai/customize/connectors',
    steps: ['Open this page in your browser and sign in to Claude:', 'Choose Add, then Add custom connector.', 'Paste the address and choose Continue, then Add.', 'Choose Connect. Sign in here and press Connect again.'],
    note: 'In a Team or Enterprise plan an owner of the organization adds it first.',
  },
  // https://developers.openai.com/api/docs/guides/developer-mode
  chatgpt: {
    name: 'ChatGPT',
    href: 'https://chatgpt.com/plugins',
    link: 'chatgpt.com/plugins',
    steps: ['Open this page in your browser and sign in to ChatGPT:', 'Choose the plus button, then Add custom MCP server.', 'Enter a name, paste the address as Server URL and choose OAuth.', 'Read the risk warning, choose I understand and want to continue, then Create as a plugin.', 'Sign in here and press Connect.'],
    note: 'ChatGPT offers this on the web only, and not in every plan.',
  },
};

export const ASSISTANTS_TEXT = {
  intro: () => `Let your own assistant, such as Claude or ChatGPT, see your projects on ${siteName()} and pass your wishes to the agents there.`,
  address: 'Address for your assistant',
  copied: 'The address is copied',
  copyFailed: 'That did not work. Select the address and copy it.',
  add: (name: string) => `Add it to ${name}`,
  phone: (name: string, link: string) => `On a phone, if the link opens the ${name} app, type ${link} in your browser instead.`,
  none: 'No assistant is connected.',
  work: 'Sees your projects and sends work to your agents',
  look: 'Sees your projects',
  connected: (when: string) => `connected ${when}`,
  used: (when: string) => `last used ${when}`,
  unused: 'not used yet',
  ends: (date: string) => `Ends ${date} if it is not used`,
  endsAtLatest: (date: string) => `Ends ${date} at the latest`,
  disconnectTitle: (name: string) => `Disconnect ${name}?`,
  disconnectText: (name: string) => `${name} can no longer see your projects or send work. What your agents are doing goes on.`,
  disconnected: (name: string) => `${name} is disconnected`,
  otherAccount: 'Another account is signed in here now. Nothing was disconnected.',
  notice: (name: string, when: string, browser: string | null) => `${name} was connected to your account on ${when}${browser ? `, from ${browser}` : ''}.`,
  noticeHint: 'If that was not you, disconnect it and change your password.',
  noticeHintGithub: 'If that was not you, disconnect it and sign out everywhere.',
  notices: (n: number, names: string, when: string, browser: string | null) =>
    `${n} assistants were connected to your account in the last 7 days: ${names}. The newest: ${when}${browser ? `, from ${browser}` : ''}.`,
  noticesHint: 'If one was not you, disconnect it and change your password.',
  noticesHintGithub: 'If one was not you, disconnect it and sign out everywhere.',
  show: 'Show them',
  loadFailed: 'The list of assistants could not be loaded.',
  endSessionTitle: 'End this session?',
  endSession: (names: string) => `This also disconnects ${names}, which was approved there.`,
  endSessionMany: (names: string) => `This also disconnects ${names}, which were approved there.`,
  endAll: (names: string) => (names === '' ? 'Assistants are disconnected too.' : `Your assistants are disconnected too: ${names}.`),
  password: 'A new password also disconnects your assistants.',
  adminEnd: 'Their assistants are disconnected too.',
} as const;
