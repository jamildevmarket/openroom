'use client'

import { useEffect, useRef, useState } from 'react'
import { ArrowUp, Columns2, Loader2, RotateCw, Workflow, X, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { askClaude } from '@/lib/use-room'
import { cn } from '@/lib/utils'
import { ClaudeMark } from '../transcript-panel'

/** label, what's sent, icon */
const QUICK_ASKS: ReadonlyArray<readonly [string, string, LucideIcon]> = [
  ['Compare', 'Compare the options we discussed', Columns2],
  ['Diagram', 'Draw this as a diagram', Workflow],
]

type Sending =
  { state: 'idle' } | { state: 'sending' } | { state: 'sent' } | { state: 'error'; message: string; ask: string }

/**
 * "Ask Claude" on the board: a small composer that pops up above the toolbar.
 * Escape, the close button or a click elsewhere on the board closes it; a sent
 * ask closes it a moment after "Sent".
 */
export function AskComposer({ roomId, name, onClose }: { roomId: string; name: string; onClose: () => void }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState<Sending>({ state: 'idle' })
  const box = useRef<HTMLFormElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)

  useEffect(() => {
    input.current?.focus()
    return () => clearTimeout(closeTimer.current)
  }, [])

  // a click anywhere outside closes it, unless a draft would be lost
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (box.current?.contains(e.target as Node)) return
      if ((e.target as Element | null)?.closest?.('[data-ask-toggle]')) return
      if (!input.current?.value.trim()) onClose()
    }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [onClose])

  async function send(value: string) {
    const ask = value.trim()
    if (!ask || sending.state === 'sending') return
    setSending({ state: 'sending' })
    try {
      await askClaude(roomId, { text: ask, from: name })
      setText('')
      setSending({ state: 'sent' })
      closeTimer.current = setTimeout(onClose, 700)
    } catch (err) {
      // keep the draft: the error says what to do, and Retry sends the same thing again
      setSending({ state: 'error', ask, message: err instanceof Error ? err.message : 'Couldn’t send. Try again.' })
    }
  }

  const busy = sending.state === 'sending'

  return (
    <form
      ref={box}
      aria-label="Ask Claude"
      className="ask-pop pointer-events-auto w-[min(34rem,100%)] rounded-2xl border bg-background p-2 shadow-lg"
      onSubmit={e => {
        e.preventDefault()
        void send(text)
      }}
      // keep the board's shortcuts and gestures out of the composer
      onKeyDown={e => {
        e.stopPropagation()
        if (e.key === 'Escape') onClose()
      }}
      onPointerDown={e => e.stopPropagation()}
      onWheel={e => e.stopPropagation()}
    >
      <div className="flex items-start gap-2 px-1 pt-1">
        <ClaudeMark className="mt-1" />
        <textarea
          ref={input}
          id="meeting-ask"
          aria-label="Ask Claude"
          value={text}
          rows={1}
          maxLength={2000}
          placeholder="Ask Claude to change the board…"
          className="field-sizing-content max-h-40 min-h-8 flex-1 resize-none bg-transparent py-1 text-[15px] leading-6 outline-none placeholder:text-muted-foreground"
          onChange={e => {
            setText(e.target.value)
            if (sending.state === 'error') setSending({ state: 'idle' })
          }}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void send(text)
            }
          }}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close"
          className="text-muted-foreground"
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
      {sending.state === 'error' && (
        <p role="alert" className="flex items-center gap-2 px-2 pt-1 text-xs text-destructive">
          <span className="min-w-0 flex-1">{sending.message}</span>
          <Button type="button" variant="outline" size="xs" onClick={() => void send(sending.ask)}>
            <RotateCw /> Retry
          </Button>
        </p>
      )}
      <div className="mt-1.5 flex items-center gap-1.5">
        {QUICK_ASKS.map(([label, prompt, Icon]) => (
          <Button
            key={prompt}
            type="button"
            variant="ghost"
            size="sm"
            title={prompt}
            className="h-7 rounded-full text-muted-foreground"
            disabled={busy}
            onClick={() => void send(prompt)}
          >
            <Icon />
            {label}
          </Button>
        ))}
        <span
          role="status"
          className={cn('ml-auto text-xs text-muted-foreground', sending.state === 'sent' && 'text-success')}
        >
          {busy ? 'Sending…' : sending.state === 'sent' ? 'Sent to Claude' : ''}
        </span>
        <Button type="submit" size="icon-sm" className="rounded-full" disabled={!text.trim() || busy} aria-label="Send">
          {busy ? <Loader2 className="animate-spin" /> : <ArrowUp />}
        </Button>
      </div>
    </form>
  )
}
