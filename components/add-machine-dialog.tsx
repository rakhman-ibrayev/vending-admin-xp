'use client'

import { useEffect } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ErrorMessage, useFormik, FormikProvider } from 'formik'
import * as Yup from 'yup'
import {
  DEFAULT_SHELF_LAYOUT,
  countsToLayout,
  layoutToCounts,
  movedSlots,
  type ShelfLayout
} from '@/lib/xp-protocol/shelf-layout'
import { ShelfLayoutEditor } from '@/components/shelf-layout-editor'

export interface FormData {
  serial_number: string
  name: string
  location: string
  description?: string
  baud_rate: number
  device_path: string
  parity: number
  data_bits: number
  stop_bits: number
  latitude?: number
  longitude?: number
  shelf_layout: ShelfLayout
  technician_password: string
  support_contacts: string
  surveillance_url?: string
}

/** The layout is edited as the number of coils on each shelf, top to bottom. */
type FormValues = Omit<FormData, 'shelf_layout'> & { shelf_layout: number[] }

const initialValues: Omit<FormData, 'shelf_layout'> = {
  serial_number: '',
  name: '',
  location: '',
  baud_rate: 115200,
  device_path: '/dev/ttyS1',
  parity: 0,
  data_bits: 8,
  stop_bits: 1,
  technician_password: '',
  support_contacts: ''
}

const validationSchema = Yup.object().shape({
  serial_number: Yup.string().required('Обязательное поле'),
  name: Yup.string().required('Обязательное поле'),
  location: Yup.string().required('Обязательное поле'),
  description: Yup.string(),
  baud_rate: Yup.number().required('Обязательное поле'),
  device_path: Yup.string().required('Обязательное поле'),
  parity: Yup.number().required('Обязательное поле'),
  data_bits: Yup.number().required('Обязательное поле'),
  stop_bits: Yup.number().required('Обязательное поле'),
  latitude: Yup.number(),
  longitude: Yup.number(),
  shelf_layout: Yup.array()
    .of(Yup.number().integer().min(1).max(10).required())
    .min(1, 'Нужна хотя бы одна полка')
    .max(10, 'Максимум 10 полок (контроллер XP)')
    .required('Обязательное поле'),
  technician_password: Yup.string().required('Обязательное поле'),
  support_contacts: Yup.string().required('Обязательное поле'),
  surveillance_url: Yup.string().url('Должен быть валидный URL').notRequired()
})

interface AddMachineDialogProps {
  open: boolean
  onClose: () => void
  defaultValues?: Partial<FormData>
  onSubmit: (values: FormData) => Promise<void> | void
  isEditing?: boolean
  /**
   * Slots that hold a product (editing only). A layout change may not move
   * them to another coil or remove them, since the product stays on its slot.
   */
  occupiedSlots?: number[]
}

export function AddMachineDialog({
  open,
  onClose,
  defaultValues,
  onSubmit,
  isEditing = false,
  occupiedSlots = []
}: AddMachineDialogProps) {
  const savedLayout = defaultValues?.shelf_layout ?? DEFAULT_SHELF_LAYOUT

  const formik = useFormik<FormValues>({
    initialValues: {
      ...initialValues,
      ...defaultValues,
      shelf_layout: layoutToCounts(savedLayout)
    },
    validationSchema,
    validate: values => {
      const moved = movedSlots(
        savedLayout,
        countsToLayout(values.shelf_layout),
        occupiedSlots
      )
      return moved.length
        ? {
            shelf_layout: `Это изменение сдвинет или удалит слоты с товаром: ${moved.join(', ')}. Сначала уберите из них товар во вкладке «Пополнение».`
          }
        : {}
    },
    onSubmit: async values => {
      await onSubmit({
        ...values,
        shelf_layout: countsToLayout(values.shelf_layout)
      })
    }
  })

  useEffect(() => {
    if (open && !defaultValues?.latitude && !defaultValues?.longitude) {
      navigator.geolocation.getCurrentPosition(
        position => {
          formik.setFieldValue('latitude', position.coords.latitude)
          formik.setFieldValue('longitude', position.coords.longitude)
        },
        error => {
          console.error('Error getting location:', error)
        }
      )
    }
  }, [open])

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="font-[family-name:var(--font-work-sans)]">
            {isEditing ? 'Редактировать аппарат' : 'Добавить новый аппарат'}
          </DialogTitle>
        </DialogHeader>

        <FormikProvider value={formik}>
          <form onSubmit={formik.handleSubmit} className="space-y-6">
            {!isEditing && (
              <div className="space-y-2">
                <Label htmlFor="serial_number">Серийный номер *</Label>
                <Input
                  id="serial_number"
                  name="serial_number"
                  value={formik.values.serial_number}
                  onChange={formik.handleChange}
                  onBlur={formik.handleBlur}
                  placeholder="SN123456"
                />
                <ErrorMessage
                  name="serial_number"
                  component="div"
                  className="text-destructive text-xs"
                />
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="name">Название аппарата *</Label>
              <Input
                id="name"
                name="name"
                value={formik.values.name}
                onChange={formik.handleChange}
                onBlur={formik.handleBlur}
                placeholder="Например: Мега Центр #1"
              />
              <ErrorMessage
                name="name"
                component="div"
                className="text-destructive text-xs"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="location">Местоположение *</Label>
              <Input
                id="location"
                name="location"
                value={formik.values.location}
                onChange={formik.handleChange}
                onBlur={formik.handleBlur}
                placeholder="Например: ТЦ Мега, 1 этаж, вход А"
              />
              <ErrorMessage
                name="location"
                component="div"
                className="text-destructive text-xs"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="latitude">Широта</Label>
              <Input
                id="latitude"
                name="latitude"
                value={formik.values.latitude}
                onChange={formik.handleChange}
                onBlur={formik.handleBlur}
              />
              <ErrorMessage
                name="latitude"
                component="div"
                className="text-destructive text-xs"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="longitude">Долгота</Label>
              <Input
                id="longitude"
                name="longitude"
                value={formik.values.longitude}
                onChange={formik.handleChange}
                onBlur={formik.handleBlur}
              />
              <ErrorMessage
                name="longitude"
                component="div"
                className="text-destructive text-xs"
              />
            </div>

            <div className="space-y-2">
              <Label>Полки и спирали *</Label>
              <p className="text-muted-foreground text-xs">
                Полки сверху вниз и сколько спиралей на каждой. Номера слотов
                проставляются автоматически, как наклейки на полках.
              </p>
              <ShelfLayoutEditor
                value={formik.values.shelf_layout}
                onChange={counts => {
                  formik.setFieldValue('shelf_layout', counts)
                  formik.setFieldTouched('shelf_layout', true, false)
                }}
                occupiedSlots={occupiedSlots}
              />
              {formik.touched.shelf_layout &&
                typeof formik.errors.shelf_layout === 'string' && (
                  <div className="text-destructive text-xs">
                    {formik.errors.shelf_layout}
                  </div>
                )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="technician_password">Код техника *</Label>
              <Input
                id="technician_password"
                name="technician_password"
                type="number"
                value={formik.values.technician_password}
                onChange={formik.handleChange}
                onBlur={formik.handleBlur}
                placeholder="Код для сервисного доступа"
              />
              <ErrorMessage
                name="technician_password"
                component="div"
                className="text-destructive text-xs"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="support_contacts">Контакты поддержки *</Label>
              <Input
                id="support_contacts"
                name="support_contacts"
                value={formik.values.support_contacts}
                onChange={formik.handleChange}
                onBlur={formik.handleBlur}
                placeholder="Контакты для связи с поддержкой"
              />
              <ErrorMessage
                name="support_contacts"
                component="div"
                className="text-destructive text-xs"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="surveillance_url">
                Ссылка на видеонаблюдение
              </Label>
              <Input
                id="surveillance_url"
                name="surveillance_url"
                value={formik.values.surveillance_url}
                onChange={formik.handleChange}
                onBlur={formik.handleBlur}
                placeholder="URL камеры видеонаблюдения"
              />
              <ErrorMessage
                name="surveillance_url"
                component="div"
                className="text-destructive text-xs"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="description">Дополнительная информация</Label>
              <Textarea
                id="description"
                name="description"
                value={formik.values.description}
                onChange={formik.handleChange}
                onBlur={formik.handleBlur}
                placeholder="Особенности установки, контактная информация и т.д."
                rows={3}
              />
              <ErrorMessage
                name="description"
                component="div"
                className="text-destructive text-xs"
              />
            </div>

            {/* Advanced fields */}
            <div className="grid grid-cols-2 gap-6">
              <div className="space-y-2">
                <Label htmlFor="baud_rate">Baud Rate *</Label>
                <Input
                  id="baud_rate"
                  name="baud_rate"
                  type="number"
                  value={formik.values.baud_rate}
                  onChange={formik.handleChange}
                  onBlur={formik.handleBlur}
                  disabled
                />
                <ErrorMessage
                  name="baud_rate"
                  component="div"
                  className="text-destructive text-xs"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="parity">Parity *</Label>
                <Input
                  id="parity"
                  name="parity"
                  type="number"
                  value={formik.values.parity}
                  onChange={formik.handleChange}
                  onBlur={formik.handleBlur}
                  disabled
                />
                <ErrorMessage
                  name="parity"
                  component="div"
                  className="text-destructive text-xs"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="data_bits">Data Bits *</Label>
                <Input
                  id="data_bits"
                  name="data_bits"
                  type="number"
                  value={formik.values.data_bits}
                  onChange={formik.handleChange}
                  onBlur={formik.handleBlur}
                  disabled
                />
                <ErrorMessage
                  name="data_bits"
                  component="div"
                  className="text-destructive text-xs"
                />
              </div>

              <div className="space-y-2">
                <Label htmlFor="stop_bits">Stop Bits *</Label>
                <Input
                  id="stop_bits"
                  name="stop_bits"
                  type="number"
                  value={formik.values.stop_bits}
                  onChange={formik.handleChange}
                  onBlur={formik.handleBlur}
                  disabled
                />
                <ErrorMessage
                  name="stop_bits"
                  component="div"
                  className="text-destructive text-xs"
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="device_path">Device Path *</Label>
              <Input
                id="device_path"
                name="device_path"
                value={formik.values.device_path}
                onChange={formik.handleChange}
                onBlur={formik.handleBlur}
                disabled
              />
              <ErrorMessage
                name="device_path"
                component="div"
                className="text-destructive text-xs"
              />
            </div>

            <DialogFooter className="grid grid-cols-2 gap-2">
              <Button type="button" variant="outline" onClick={onClose}>
                Отмена
              </Button>

              <Button type="submit" disabled={formik.isSubmitting}>
                {formik.isSubmitting
                  ? 'Сохраняем...'
                  : isEditing
                    ? 'Сохранить'
                    : 'Добавить'}
              </Button>
            </DialogFooter>
          </form>
        </FormikProvider>
      </DialogContent>
    </Dialog>
  )
}
