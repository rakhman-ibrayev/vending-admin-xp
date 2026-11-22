'use client'

import { useState, useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  Search,
  Filter,
  Package,
  AlertTriangle,
  TrendingUp,
  TrendingDown
} from 'lucide-react'
import { format, startOfMonth, endOfMonth } from 'date-fns'
import { useProductsList } from '@/entities/products/use-products-list'
import { useProductSalesByDay } from '@/entities/analytics/use-product-sales-by-day'
import { ProductStatusBadge } from '@/components/product-status-badge'
import { formatPrice } from '@/lib/prices/format-price'
import { EditProductNameKk } from '@/features/edit-product-name-kk'

export default function InventoryPage() {
  const productsQuery = useProductsList()

  // Calculate current month date range
  const currentMonth = useMemo(() => {
    const now = new Date()

    return {
      startDate: format(startOfMonth(now), 'yyyy-MM-dd'),
      endDate: format(endOfMonth(now), 'yyyy-MM-dd')
    }
  }, [])

  // Fetch sales data for current month
  const { data: salesData } = useProductSalesByDay({
    startDate: currentMonth.startDate,
    endDate: currentMonth.endDate
  })

  // Calculate sales per product for current month
  const productSalesThisMonth = useMemo(() => {
    if (!salesData?.sales) return new Map<number, number>()

    const salesMap = new Map<number, number>()

    salesData.sales.forEach(sale => {
      const productId = sale.product_id
      const numSales = sale.num_sales || 0
      if (productId) {
        salesMap.set(productId, (salesMap.get(productId) || 0) + numSales)
      }
    })
    return salesMap
  }, [salesData])

  const products =
    productsQuery.data?.products.map(product => ({
      id: product.id,
      name: product.name,
      nameKk: product.name_kk,
      category: product.category || '',
      price: product.price,
      totalStock: product.stock,
      lowStockThreshold: 20,
      salesThisMonth: productSalesThisMonth.get(product.id) || 0
    })) || []

  const categories = Array.from(
    products.reduce((acc, curr) => {
      acc.add(curr.category)
      return acc
    }, new Set<string>())
  )

  const [searchTerm, setSearchTerm] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('Все')
  const [stockFilter, setStockFilter] = useState('all')

  const filteredProducts = products.filter(product => {
    const matchesSearch =
      product.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      (product.nameKk ?? '').toLowerCase().includes(searchTerm.toLowerCase()) ||
      product.category.toLowerCase().includes(searchTerm.toLowerCase()) ||
      product.id.toString().includes(searchTerm.toLowerCase())

    const matchesCategory =
      categoryFilter === 'Все' || product.category === categoryFilter

    const matchesStock =
      stockFilter === 'all' ||
      (stockFilter === 'low' &&
        product.totalStock <= product.lowStockThreshold) ||
      (stockFilter === 'out' && product.totalStock === 0)

    return matchesSearch && matchesCategory && matchesStock
  })

  const lowStockCount = products.filter(
    p => p.totalStock <= p.lowStockThreshold && p.totalStock > 0
  ).length

  const outOfStockCount = products.filter(p => p.totalStock === 0).length

  const totalValue = products.reduce(
    (sum, p) => sum + p.totalStock * p.price,
    0
  )

  return (
    <main className="space-y-6">
      {/* Header */}
      <div>
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-foreground font-[family-name:var(--font-work-sans)]">
              Управление товарами
            </h1>

            <p className="text-muted-foreground mt-2">
              Контроль запасов и управление ассортиментом
            </p>
          </div>
        </div>
      </div>

      {/* Stats Cards */}
      <div className="grid gap-4 md:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Всего товаров</CardTitle>

            <Package className="h-4 w-4 text-muted-foreground" />
          </CardHeader>

          <CardContent>
            <div className="text-2xl font-bold">{products.length}</div>

            <p className="text-xs text-muted-foreground">активных позиций</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Низкие запасы</CardTitle>

            <AlertTriangle className="h-4 w-4 text-yellow-500" />
          </CardHeader>

          <CardContent>
            <div className="text-2xl font-bold text-yellow-600">
              {lowStockCount}
            </div>

            <p className="text-xs text-muted-foreground">требуют пополнения</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Нет в наличии</CardTitle>

            <TrendingDown className="h-4 w-4 text-red-500" />
          </CardHeader>

          <CardContent>
            <div className="text-2xl font-bold text-red-600">
              {outOfStockCount}
            </div>

            <p className="text-xs text-muted-foreground">товаров закончилось</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">
              Стоимость запасов
            </CardTitle>

            <TrendingUp className="h-4 w-4 text-green-500" />
          </CardHeader>

          <CardContent>
            <div className="text-2xl font-bold">{formatPrice(totalValue)}</div>

            <p className="text-xs text-muted-foreground">общая стоимость</p>
          </CardContent>
        </Card>
      </div>

      {/* Filters */}
      <Card>
        <CardContent>
          <div className="flex flex-col sm:flex-row gap-4">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" />

              <Input
                placeholder="Поиск товаров..."
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                className="pl-10"
              />
            </div>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="gap-2 bg-transparent min-w-0"
                >
                  <Filter className="h-4 w-4" />
                  <span className="truncate">Категория: {categoryFilter}</span>
                </Button>
              </DropdownMenuTrigger>

              <DropdownMenuContent className="p-0 w-[var(--radix-popper-anchor-width)]">
                <DropdownMenuItem onClick={() => setCategoryFilter('Все')}>
                  Все
                </DropdownMenuItem>

                {categories.map(category => (
                  <DropdownMenuItem
                    key={category}
                    onClick={() => setCategoryFilter(category)}
                  >
                    {category}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" className="gap-2 bg-transparent">
                  <Package className="h-4 w-4" />
                  Запасы:{' '}
                  {stockFilter === 'all'
                    ? 'Все'
                    : stockFilter === 'low'
                      ? 'Низкие'
                      : 'Закончились'}
                </Button>
              </DropdownMenuTrigger>

              <DropdownMenuContent className="p-0 w-[var(--radix-popper-anchor-width)]">
                <DropdownMenuItem onClick={() => setStockFilter('all')}>
                  Все товары
                </DropdownMenuItem>

                <DropdownMenuItem onClick={() => setStockFilter('low')}>
                  Низкие запасы
                </DropdownMenuItem>

                <DropdownMenuItem onClick={() => setStockFilter('out')}>
                  Нет в наличии
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </CardContent>
      </Card>

      {/* Products Table */}
      <Card>
        <CardHeader>
          <CardTitle>Товары ({filteredProducts.length})</CardTitle>
        </CardHeader>

        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Товар</TableHead>

                <TableHead>Цена</TableHead>

                <TableHead>Запас</TableHead>

                <TableHead>Статус</TableHead>

                <TableHead className="text-right">Продажи за месяц</TableHead>
              </TableRow>
            </TableHeader>

            <TableBody>
              {filteredProducts.map(product => {
                const isLowStock =
                  product.totalStock <= product.lowStockThreshold &&
                  product.totalStock > 0
                const isOutOfStock = product.totalStock === 0

                return (
                  <TableRow key={product.id}>
                    <TableCell>
                      <div className="font-medium">{product.name}</div>
                      <EditProductNameKk
                        productId={product.id}
                        name={product.name}
                        nameKk={product.nameKk}
                      />
                    </TableCell>

                    <TableCell>{formatPrice(product.price)}</TableCell>

                    <TableCell>
                      <span
                        className={`font-medium ${
                          isOutOfStock
                            ? 'text-red-600'
                            : isLowStock
                              ? 'text-yellow-600'
                              : 'text-foreground'
                        }`}
                      >
                        {product.totalStock}
                      </span>
                    </TableCell>

                    <TableCell>
                      <ProductStatusBadge
                        isLowStock={isLowStock}
                        isOutOfStock={isOutOfStock}
                      />
                    </TableCell>

                    <TableCell>
                      <div className="flex items-center gap-1 justify-end">
                        {product.salesThisMonth}
                      </div>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>

          {filteredProducts.length === 0 && (
            <div className="text-center py-12">
              <Package className="h-12 w-12 text-muted-foreground mx-auto mb-4" />

              <h3 className="text-lg font-semibold mb-2">Товары не найдены</h3>

              <p className="text-muted-foreground">
                Попробуйте изменить параметры поиска или добавить новый товар
              </p>
            </div>
          )}
        </CardContent>
      </Card>
    </main>
  )
}
