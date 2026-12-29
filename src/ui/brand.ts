/**
 * The names the UI's own sentences use for the product and its built-in AI, and the words of the guide in the chat (spec
 * §7.8) that belong to a product. New visible text takes them from here.
 */
export const BRAND = {
  name: 'halugraph',
  aiName: 'halugraph AI',
  guide: {
    question: 'What do you want to make?',
    /** On every card: these words are not the AI's. */
    note: 'fixed text by halugraph, not the AI',
    /** Each fills the message box; the user sends it. */
    ideas: ['A metronome with a big start button', 'A drawing pad with three brushes', 'A photo with a brightness slider'],
  },
} as const;
