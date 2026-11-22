'use client'

import { Button } from '@/components/ui/button'
import { XP_MAX_COLS, XP_MAX_ROWS } from '@/lib/xp-protocol/constants'
import { countsToLayout } from '@/lib/xp-protocol/shelf-layout'
import { cn } from '@/lib/classnames/cn'
import { Minus, Plus, Trash2 } from 'lucide-react'

interface ShelfLayoutEditorProps {
  /** Number of coils on each shelf, top to bottom. */
  value: number[]
  onChange: (counts: number[]) => void
  /** Slots that hold a product, highlighted so the admin sees what a change affects. */
  occupiedSlots?: number[]
}

/**
 * Edits a machine's shelves as "how many coils on each shelf". Slot numbers
 * follow automatically (top to bottom, left to right) and are drawn like the
 * red labels on the machine's shelves.
 */
export function ShelfLayoutEditor({
  value,
  onChange,
  occupiedSlots = []
}: ShelfLayoutEditorProps) {
  const layout = countsToLayout(value)
  const occupied = new Set(occupiedSlots)

  const setCount = (shelf: number, count: number) =>
    onChange(value.map((n, i) => (i === shelf ? count : n)))

  return (
    <div className="space-y-2">
      {layout.map((slots, shelf) => (
        <div
          key={shelf}
          className="flex items-center gap-2 rounded-md border p-2"
        >
          <span className="text-muted-foreground w-16 shrink-0 text-sm">
            Полка {shelf + 1}
          </span>

          <Button
            type="button"
            size="icon"
            variant="outline"
            className="size-8"
            aria-label="Убрать спираль"
            disabled={value[shelf] <= 1}
            onClick={() => setCount(shelf, value[shelf] - 1)}
          >
            <Minus />
          </Button>
          <span className="w-5 text-center tabular-nums">{value[shelf]}</span>
          <Button
            type="button"
            size="icon"
            variant="outline"
            className="size-8"
            aria-label="Добавить спираль"
            disabled={value[shelf] >= XP_MAX_COLS}
            onClick={() => setCount(shelf, value[shelf] + 1)}
          >
            <Plus />
          </Button>

          <div className="flex flex-1 flex-wrap gap-1 pl-2">
            {slots.map(slot => (
              <span
                key={slot}
                title={occupied.has(slot) ? 'В слоте есть товар' : undefined}
                className={cn(
                  'grid size-7 place-items-center rounded-full font-mono text-xs font-semibold',
                  occupied.has(slot)
                    ? 'bg-red-600 text-white'
                    : 'border border-red-600 text-red-600'
                )}
              >
                {String(slot).padStart(2, '0')}
              </span>
            ))}
          </div>

          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-8"
            aria-label="Удалить полку"
            disabled={value.length <= 1}
            onClick={() => onChange(value.filter((_, i) => i !== shelf))}
          >
            <Trash2 />
          </Button>
        </div>
      ))}

      <div className="flex items-center justify-between">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={value.length >= XP_MAX_ROWS}
          onClick={() => onChange([...value, 1])}
        >
          <Plus /> Добавить полку
        </Button>
        <span className="text-muted-foreground text-sm">
          Всего слотов: {layout.flat().length}
          {occupied.size > 0 && ' · закрашены слоты с товаром'}
        </span>
      </div>
    </div>
  )
}
