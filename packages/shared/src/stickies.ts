/**
 * Sticky colours, agreed between the agent and the browser. Claude no longer
 * draws a sticky per note (notes live in the Notes view), but people still put
 * their own stickies on the board, and older boards have Claude's.
 */

/** Note kinds, as in index.ts (repeated here so this file has no imports). */
type Kind = 'idea' | 'decision' | 'action' | 'question' | 'number'

/**
 * Sticky colours per kind: the tldraw colour name, and the paper colour the
 * browser paints that name with.
 */
export const NOTE_COLOR = {
  idea: { tldraw: 'yellow', paper: '#ffe695' },
  decision: { tldraw: 'light-green', paper: '#bcebd7' },
  action: { tldraw: 'light-blue', paper: '#c4e1ff' },
  question: { tldraw: 'light-violet', paper: '#ded1ff' },
  number: { tldraw: 'grey', paper: '#ebe7df' },
} as const satisfies Record<Kind, { tldraw: string; paper: string }>
