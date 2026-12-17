'use client'

import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/** An icon in the header that shows its message on hover or focus, instead of a line of text. */
export function Hint({
  icon: Icon,
  label,
  children,
  className,
  iconClassName,
  role,
}: {
  icon: LucideIcon
  /** read by screen readers; also the tooltip when there are no children */
  label: string
  children?: ReactNode
  className?: string
  iconClassName?: string
  role?: 'status' | 'alert'
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          role={role}
          aria-label={label}
          className={cn(
            'inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50',
            className,
          )}
        >
          <Icon className={cn('size-4', iconClassName)} />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="block max-w-xs text-pretty">
        {children ?? label}
      </TooltipContent>
    </Tooltip>
  )
}
