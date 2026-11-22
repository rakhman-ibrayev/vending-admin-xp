'use client'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useUpdateProductNameKk } from '@/entities/products/use-update-product-name-kk'
import { Languages } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

interface EditProductNameKkProps {
  productId: number
  /** Russian name from 1C, shown for reference. */
  name: string
  nameKk: string | null
}

/**
 * Kazakh name under the product's Russian name, with a dialog to edit it.
 * The kiosk shows it in Kazakh mode and falls back to the Russian name.
 */
export function EditProductNameKk({
  productId,
  name,
  nameKk
}: EditProductNameKkProps) {
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState(nameKk ?? '')
  const mutation = useUpdateProductNameKk()

  const openDialog = () => {
    setValue(nameKk ?? '')
    setOpen(true)
  }

  const handleSave = async () => {
    try {
      await mutation.mutateAsync({ id: productId, nameKk: value })
      toast.success('Название на казахском сохранено')
      setOpen(false)
    } catch (error) {
      console.error('Failed to save Kazakh name:', error)
      toast.error('Не удалось сохранить название')
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={openDialog}
        className="mt-0.5 flex items-center gap-1.5 text-left text-sm text-muted-foreground hover:text-foreground"
      >
        <Languages className="h-3.5 w-3.5 shrink-0" />
        {nameKk ? (
          <span>{nameKk}</span>
        ) : (
          <span className="text-yellow-600">
            Добавить название на казахском
          </span>
        )}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle>Название на казахском</DialogTitle>
            <DialogDescription>{name}</DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Label htmlFor={`name-kk-${productId}`}>Атауы</Label>
            <Input
              id={`name-kk-${productId}`}
              value={value}
              onChange={e => setValue(e.target.value)}
              placeholder="Мысалы: Eva күндізгі, 12 дана"
              autoFocus
            />
            <p className="text-xs text-muted-foreground">
              Показывается на аппарате на казахском языке. Если поле пустое,
              покупатели увидят название на русском.
            </p>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Отмена
            </Button>
            <Button onClick={handleSave} disabled={mutation.isPending}>
              Сохранить
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
