/**
 * The texts halugraph writes into the main graph of a new project (`templates/project/graphs/main.yml`), trimmed: the one
 * of today first, then those of earlier versions. A project whose main graph holds only these has nothing made in it yet
 * (`view.ts`). When the template changes, add the new text and keep the old ones; `view.test.ts` compares the first.
 */
import type { COMMENT_TYPE, OUTPUT_TYPE } from '../../shared/types';

const STEPS = `1. Add nodes: drag them from the Library, or double-click the canvas. Try a ui/button and a ui/label.
2. Wire them: drag from an output (right side) to an input (left side). Everything you want to SEE goes into the App node's \`content\`.
3. Say what each node should do: select it and write its action in the Inspector, in plain words.
4. Save with Ctrl+S (every save is a git commit), then Compile with F5.
5. The agent builds your app — try it in the Preview panel.`;

export const SEEDED_TEXTS: Record<typeof COMMENT_TYPE | typeof OUTPUT_TYPE, readonly string[]> = {
  comment: [
    `Start here: tell the AI in the chat what to make, or patch it yourself.\n\n${STEPS}\n\nNeed ideas? Open the graphs in examples/. Help → Hands-on tour walks you through it.`,
    `Start here…\n\n${STEPS}\n\nNeed ideas? Open the graphs in examples/. Help → Tutorial walks you through it.`,
  ],
  output: ['A friendly placeholder page: the project name as a large title and one line saying “Wire UI elements into my content input to build your app”. Dark, calm, centred.'],
};
