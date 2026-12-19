/** "Marcus · Friday", "Marcus", "Friday" or "": one rule for the transcript, the Notes tab and the export. */
export function ownerDue(owner?: string | null, due?: string | null) {
  return [owner?.trim(), due?.trim()].filter(Boolean).join(' · ')
}

/** Meeting time: 83_000 → "1:23", 4_000_000 → "1:06:40" */
export function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}
