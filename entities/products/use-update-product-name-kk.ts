import { useBroadcastToMachine } from '@/entities/vending-machines/use-broadcast-to-machine'
import { updateProductNameKk } from '@/lib/supabase/queries/update-product-name-kk.query'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { productsQueries } from './products.rq'

/** Saves a product's Kazakh name and tells the machines stocking it to refresh. */
export function useUpdateProductNameKk() {
  const queryClient = useQueryClient()
  const { mutateAsync: broadcast } = useBroadcastToMachine()

  return useMutation({
    mutationFn: updateProductNameKk,

    onSuccess: async ({ serialNumbers }) => {
      await queryClient.invalidateQueries({ queryKey: productsQueries.all() })

      const results = await Promise.allSettled(
        serialNumbers.map(serial_number =>
          broadcast({ serial_number, event: 'update' })
        )
      )

      if (results.some(result => result.status === 'rejected')) {
        toast.error('Не удалось оповестить часть аппаратов', {
          description:
            'Название сохранено; аппараты подхватят его при следующем обновлении',
          closeButton: true
        })
      }
    }
  })
}
