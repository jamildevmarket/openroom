/**
 * A request someone put to Claude: typed in the board's "Ask Claude" box, or
 * said out loud ("Claude, …"). Every request goes to the board agent in order,
 * and an ask leaves the queue only once a run with it succeeded.
 */
export type Ask = {
  id: string
  from: string
  text: string
  /** said out loud in the call */
  spoken: boolean
  /** the current text of what they selected on the board, if anything */
  selection?: string[]
  /** failed runs so far */
  attempts: number
  /** when it was asked (ms epoch), to log how long it waited */
  createdAt: number
}
