/**
 * *(brands, spec §13.18)* halugraph's own brand: what a site without `brand:` in cloud.yaml is. Its look is the code's
 * (`look: null`) and its landing page's longer texts stand in `src/cloud/gateway/site.ts`; here is what every page shares.
 * Pure.
 */
import type { Brand } from '../brand';

export const HALUGRAPH: Brand = {
  name: 'halugraph',
  site: 'halugraph.com',
  aiName: 'halugraph AI',
  agents: null,
  wordmark: [{ text: 'halugraph', tone: 'plain' }],
  look: null,
  badge: null,
  links: { home: null, privacy: null, terms: null },
  attribution: false,
  downloads: true,
  reserved: [],
  texts: {
    'landing.title': 'halugraph — patch nodes, let an AI agent be the compiler',
    'landing.description': 'A node editor for apps: wire nodes, describe each in plain words, and an AI coding agent turns the graph into a working web app.',
    'landing.imageAlt':
      "The halugraph editor: the conversation with the agent on the left, nodes wired together on a dark canvas, and the Inspector on the right with the selected node's action in plain words.",
    'signIn.title': 'Sign in — halugraph',
    'signIn.h1': 'Sign in to halugraph',
    'signUp.title': 'Sign up — halugraph',
    'signUp.h1': 'Create your halugraph account',
  },
};
