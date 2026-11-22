import { createClient } from '../client'

/**
 * Sets a product's Kazakh name (empty clears it) and returns the serial
 * numbers of the machines that stock it, so they can be told to refresh.
 */
export const updateProductNameKk = async ({
  id,
  nameKk
}: {
  id: number
  nameKk: string
}) => {
  const supabase = createClient()
  const value = nameKk.trim() || null

  const { error } = await supabase
    .from('products')
    .update({ name_kk: value })
    .eq('id', id)

  if (error) throw error

  const { data: slots, error: slotsError } = await supabase
    .from('machine_products')
    .select('vending_machines ( serial_number )')
    .eq('product_id', id)

  if (slotsError) throw slotsError

  const serialNumbers = Array.from(
    new Set(
      (slots ?? [])
        .map(slot => slot.vending_machines?.serial_number)
        .filter((serial): serial is string => !!serial)
    )
  )

  return { nameKk: value, serialNumbers }
}
