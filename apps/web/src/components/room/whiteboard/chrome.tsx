'use client'

import { useCallback, useState } from 'react'
import { useValue, type Editor } from 'tldraw'
import {
  ArrowUpRight,
  Sparkles,
  Crosshair,
  Eraser,
  Hand,
  Maximize,
  Minus,
  MousePointer2,
  Pencil,
  Plus,
  Redo2,
  StickyNote,
  Type,
  Undo2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription } from '@/components/ui/empty'
import { Kbd } from '@/components/ui/kbd'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { useFocus } from '../focus'
import { AskComposer } from './ask-composer'
import { Orbit } from './orbit'
import { CLAUDE, fitAll } from './whiteboard'

type ChromeProps = {
  editor: Editor
  ended: boolean
  empty: boolean
  /** set while Claude takes questions (a meeting that hasn't ended) */
  ask?: { roomId: string; name: string }
  /** what Claude is doing right now ("Thinking", "Drawing"), or null when it's idle */
  working: string | null
}

export function BoardChrome({ editor, ended, empty, ask, working }: ChromeProps) {
  const [asking, setAsking] = useState(false)
  const close = useCallback(() => setAsking(false), [])
  return (
    <>
      {empty && !asking && <EmptyHint ended={ended} />}
      <div className="pointer-events-none absolute inset-x-3 bottom-12 z-10 flex flex-col items-center gap-3 @min-[890px]:bottom-4">
        {ask && asking && <AskComposer roomId={ask.roomId} name={ask.name} onClose={close} />}
        <div className="flex w-full flex-wrap items-center justify-center gap-2 @min-[760px]:gap-5">
          <Camera editor={editor} ended={ended} />
          <Tools editor={editor} asking={asking} working={working} onAsk={ask ? () => setAsking(a => !a) : undefined} />
        </div>
      </div>
    </>
  )
}

const TOOLS = [
  { id: 'select', icon: MousePointer2, label: 'Select', kbd: 'V' },
  { id: 'hand', icon: Hand, label: 'Pan', kbd: 'H' },
  { id: 'note', icon: StickyNote, label: 'Sticky note', kbd: 'N' },
  { id: 'draw', icon: Pencil, label: 'Draw', kbd: 'D' },
  { id: 'text', icon: Type, label: 'Text', kbd: 'T' },
  { id: 'arrow', icon: ArrowUpRight, label: 'Arrow', kbd: 'A' },
  { id: 'eraser', icon: Eraser, label: 'Eraser', kbd: 'E' },
] as const

const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform)

function Tools({
  editor,
  asking,
  working,
  onAsk,
}: {
  editor: Editor
  asking: boolean
  working: string | null
  onAsk?: () => void
}) {
  const current = useValue('tool', () => editor.getCurrentToolId(), [editor])
  const canUndo = useValue('can undo', () => editor.getCanUndo(), [editor])
  const canRedo = useValue('can redo', () => editor.getCanRedo(), [editor])
  const mod = isMac() ? '⌘' : 'Ctrl'
  return (
    <div className="board-dock max-w-full overflow-x-auto">
      {TOOLS.map(t => (
        <Tooltip key={t.id}>
          <TooltipTrigger asChild>
            <Button
              variant={current === t.id ? 'default' : 'ghost'}
              size="icon"
              aria-label={t.label}
              aria-pressed={current === t.id}
              onClick={() => editor.setCurrentTool(t.id)}
            >
              <t.icon />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" className="flex items-center gap-2">
            {t.label} <Kbd>{t.kbd}</Kbd>
          </TooltipContent>
        </Tooltip>
      ))}
      <Separator orientation="vertical" className="mx-1" />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon" aria-label="Undo" disabled={!canUndo} onClick={() => editor.undo()}>
            <Undo2 />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top" className="flex items-center gap-2">
          Undo <Kbd>{mod} Z</Kbd>
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon" aria-label="Redo" disabled={!canRedo} onClick={() => editor.redo()}>
            <Redo2 />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top" className="flex items-center gap-2">
          Redo <Kbd>{mod} ⇧ Z</Kbd>
        </TooltipContent>
      </Tooltip>
      {onAsk && (
        <>
          <Separator orientation="vertical" className="mx-1" />
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onAsk}
                data-ask-toggle
                aria-label={working ? `Ask Claude (${working.toLowerCase()}…)` : 'Ask Claude'}
                aria-expanded={asking}
                className={cn(
                  'flex h-9 shrink-0 items-center gap-2 rounded-xl px-2 text-sm text-claude outline-none transition-[background-color,padding] duration-300 hover:bg-claude-soft focus-visible:ring-[3px] focus-visible:ring-ring/50',
                  (asking || working) && 'bg-claude-soft',
                  working && 'pr-3',
                )}
              >
                <Orbit active={!!working} size={24} />
                {working && (
                  <span role="status" className="animate-rise font-medium whitespace-nowrap">
                    {working}…
                  </span>
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">Ask Claude</TooltipContent>
          </Tooltip>
        </>
      )}
    </div>
  )
}

function Camera({ editor, ended }: { editor: Editor; ended: boolean }) {
  const zoom = useValue('zoom', () => Math.round(editor.getZoomLevel() * 100), [editor])
  const { setFollow } = useFocus()
  const follow = useValue('following Claude', () => editor.getInstanceState().followingUserId === CLAUDE, [editor])

  return (
    <div className="board-dock">
      <Button
        variant="ghost"
        size="icon"
        aria-label="Zoom out"
        className="text-muted-foreground"
        onClick={() => editor.zoomOut(undefined, { animation: { duration: 200 } })}
      >
        <Minus />
      </Button>
      <span className="tabular w-11 text-center font-mono text-xs text-muted-foreground">{zoom}%</span>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Zoom in"
        className="text-muted-foreground"
        onClick={() => editor.zoomIn(undefined, { animation: { duration: 200 } })}
      >
        <Plus />
      </Button>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Show everything"
            className="text-muted-foreground"
            onClick={() => fitAll(editor)}
          >
            <Maximize />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">Show the whole board</TooltipContent>
      </Tooltip>
      {!ended && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              aria-label={follow ? 'Stop following Claude' : 'Follow Claude'}
              aria-pressed={follow}
              onClick={() => {
                // turning it off by hand sticks until it's turned back on
                setFollow(!follow)
                if (follow) editor.stopFollowingUser()
                else editor.startFollowingUser(CLAUDE)
              }}
              className={cn(
                'gap-1.5',
                follow ? 'bg-claude-soft text-claude hover:bg-claude-soft hover:text-claude' : 'text-muted-foreground',
              )}
            >
              <Crosshair />
              <span className="hidden @min-[900px]:inline">{follow ? 'Following Claude' : 'Follow Claude'}</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">
            {follow
              ? 'You see what Claude sees. Pan or zoom to look around on your own.'
              : 'Go to Claude and follow its cursor'}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}

function EmptyHint({ ended }: { ended: boolean }) {
  return (
    <Empty className="pointer-events-none absolute inset-0 pb-28">
      <EmptyHeader>
        <Sparkles className="mb-2 size-6 text-claude" />
        <EmptyTitle>{ended ? 'No notes on the board' : 'Claude is listening'}</EmptyTitle>
        <EmptyDescription>
          {ended
            ? 'You can still draw or add sticky notes.'
            : 'Ideas and decisions appear here as you talk. Ask Claude to sketch a diagram or sort the notes.'}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}
