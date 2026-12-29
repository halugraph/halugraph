/**
 * *(brands, spec §13.18)* The words of this process: a hosted project server and a workspace's supervisor serve one site, which may have
 * a brand. `runProjectServer` sets the names from its spec, the supervisor from the gateway's requests; the local program never does, so
 * `say` returns every text as it is there.
 *
 * What a user can read in the browser goes through `say` where it is written (`siteWords.test.ts` finds one that does not): fixed
 * sentences only, a user's words as the values of a tag. The command line and logs keep the program's name, and so do the texts for the
 * agent: its tools, commands and manual have it too. `agentNames` tells it once what to say to the user.
 */
import { sayer, type Say, type SiteNames } from '../shared/siteNames';

let names: SiteNames | null = null;
let current: Say = sayer(null);

export function setSiteNames(given: SiteNames | null): void {
  names = given;
  current = sayer(given);
}

export const siteNames = (): SiteNames | null => names;

/** One of our sentences in the site's words. It is read when it is called: never at the top of a module. */
export const say: Say = (text: string | TemplateStringsArray, ...values: unknown[]) => (typeof text === 'string' ? current(text) : current(text, ...values));

/** What the agent calls things in front of the user (hello, and the MCP server's own instructions); none without a brand. */
export const agentNames = (): string[] =>
  names === null
    ? []
    : [
        `The user knows halugraph as ${names.name} and halugraph AI as ${names.aiName}. Use only those names in everything they can read (replies, questions, status lines, summaries, node texts, the app). Commands, tools and files keep theirs (halugraph-client, .hlg).`,
      ];
