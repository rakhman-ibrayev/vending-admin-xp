-- Seed data for vending machine admin system
-- This file runs after migrations and populates the database with sample data

-- Create test user directly in auth tables
-- Based on Stack Overflow solution: https://stackoverflow.com/a/...
INSERT INTO
    auth.users (
        instance_id,
        id,
        aud,
        role,
        email,
        encrypted_password,
        email_confirmed_at,
        recovery_sent_at,
        last_sign_in_at,
        raw_app_meta_data,
        raw_user_meta_data,
        created_at,
        updated_at,
        confirmation_token,
        email_change,
        email_change_token_new,
        recovery_token
    )
VALUES (
    '00000000-0000-0000-0000-000000000000',
    '550e8400-e29b-41d4-a716-446655440000'::uuid,
    'authenticated',
    'authenticated',
    'user@mail.com',
    extensions.crypt('Qwerty123', extensions.gen_salt('bf')),
    current_timestamp,
    current_timestamp,
    current_timestamp,
    '{"provider":"email","providers":["email"]}',
    '{"name":"Test User","role":"admin"}',
    current_timestamp,
    current_timestamp,
    '',
    '',
    '',
    ''
);

-- Create identity for the test user
INSERT INTO
    auth.identities (
        id,
        provider_id,
        user_id,
        identity_data,
        provider,
        last_sign_in_at,
        created_at,
        updated_at
    )
VALUES (
    '550e8400-e29b-41d4-a716-446655440001'::uuid,
    '550e8400-e29b-41d4-a716-446655440000'::uuid,
    '550e8400-e29b-41d4-a716-446655440000'::uuid,
    '{"sub":"550e8400-e29b-41d4-a716-446655440000","email":"user@mail.com"}'::jsonb,
    'email',
    current_timestamp,
    current_timestamp,
    current_timestamp
);

-- Products: period care and other women's products.
-- Names are what customers see on the kiosk: name_kk in Kazakh mode (the
-- default), name in Russian mode or when name_kk is NULL. The kiosk colours a card by its
-- category: "Дневные…" yellow, "Ночные…" navy, "Ежедневные…" white; any other
-- category follows the slot pattern. Prices and pack sizes are placeholders:
-- replace them with the real assortment. Images stay NULL until real photos are
-- uploaded (the kiosk shows an empty tile).
INSERT INTO public.products (name, name_kk, sku, price, stock, category, unit, image) VALUES
('Eva дневные, 12 шт',                   'Eva күндізгі, 12 дана',                        'EVA-DAY-12',     900, 60, 'Дневные прокладки',    'уп', NULL),
('Ночные прокладки, 8 шт',               'Түнгі төсемдер, 8 дана',                       'PADS-NIGHT-8',  1000, 40, 'Ночные прокладки',     'уп', NULL),
('Ежедневные прокладки, 20 шт',          'Күнделікті төсемдер, 20 дана',                 'LINERS-20',      700, 50, 'Ежедневные прокладки', 'уп', NULL),
('Тампоны Normal, 8 шт',                 'Тампондар Normal, 8 дана',                     'TAMP-NORMAL-8', 1200, 30, 'Тампоны',              'уп', NULL),
('Тампоны Super, 8 шт',                  'Тампондар Super, 8 дана',                      'TAMP-SUPER-8',  1300, 20, 'Тампоны',              'уп', NULL),
('Салфетки для интимной гигиены, 15 шт', 'Интимдік гигиенаға арналған майлықтар, 15 дана', 'WIPES-INT-15', 600, 40, 'Интимная гигиена',     'уп', NULL),
('Тест на беременность',                 'Жүктілік тесті',                               'PREG-TEST-1',    900, 20, 'Тесты',                'шт', NULL);

-- Vending machines. VM001 and VM002 have the real machine's layout (two
-- single-coil shelves, then three shelves of two coils). VM003 has 12 slots to
-- exercise the kiosk's grid with a larger layout; its slot 12 is left empty.
INSERT INTO public.vending_machines (
  serial_number, name, location, latitude, longitude, status,
  shelf_layout, baud_rate, data_bits, parity, stop_bits,
  device_path, technician_password, support_contacts
) VALUES
(
  'VM001', 'Бизнес-центр, 2 этаж', 'пр. Абая 123, Алматы', 43.2389, 76.8897, 'online',
  '[[1],[2],[3,4],[5,6],[7,8]]', 115200, 8, 0, 1, '/dev/ttyS1', 'tech123', '+7 700 000 00 00'
),
(
  'VM002', 'Университет, корпус А', 'ул. Сатпаева 22, Алматы', 43.2361, 76.9312, 'online',
  '[[1],[2],[3,4],[5,6],[7,8]]', 115200, 8, 0, 1, '/dev/ttyS1', 'tech456', '+7 700 000 00 00'
),
(
  'VM003', 'Фитнес-клуб', 'пр. Республики 456, Астана', 51.1694, 71.4491, 'offline',
  '[[1],[2],[3,4],[5,6],[7,8],[9,10],[11,12]]', 115200, 8, 0, 1, '/dev/ttyS1', 'tech789', NULL
);

-- Slot contents. Single-coil shelves (slots 1–2) hold bulky night/day packs;
-- the denser two-coil shelves hold the rest. VM002 slot 5 is sold out.
INSERT INTO public.machine_products (machine_id, product_id, slot_index, current_stock, max_capacity, last_restocked)
SELECT m.id, p.id, v.slot_index, v.current_stock, v.max_capacity, NOW() - v.restocked_ago
FROM (VALUES
  -- VM001
  ('VM001', 'EVA-DAY-12',     1,  8, 10, INTERVAL '1 day'),
  ('VM001', 'PADS-NIGHT-8',   2,  6, 10, INTERVAL '1 day'),
  ('VM001', 'LINERS-20',      3, 12, 15, INTERVAL '1 day'),
  ('VM001', 'TAMP-NORMAL-8',  4,  9, 15, INTERVAL '1 day'),
  ('VM001', 'TAMP-SUPER-8',   5,  5, 15, INTERVAL '1 day'),
  ('VM001', 'WIPES-INT-15',   6, 10, 15, INTERVAL '1 day'),
  ('VM001', 'EVA-DAY-12',     7, 11, 15, INTERVAL '1 day'),
  ('VM001', 'PREG-TEST-1',    8,  4, 15, INTERVAL '1 day'),
  -- VM002
  ('VM002', 'EVA-DAY-12',     1,  7, 10, INTERVAL '3 days'),
  ('VM002', 'PADS-NIGHT-8',   2,  3, 10, INTERVAL '3 days'),
  ('VM002', 'LINERS-20',      3, 14, 15, INTERVAL '3 days'),
  ('VM002', 'EVA-DAY-12',     4, 10, 15, INTERVAL '3 days'),
  ('VM002', 'TAMP-NORMAL-8',  5,  0, 15, INTERVAL '3 days'),
  ('VM002', 'WIPES-INT-15',   6,  8, 15, INTERVAL '3 days'),
  ('VM002', 'PADS-NIGHT-8',   7,  9, 15, INTERVAL '3 days'),
  ('VM002', 'LINERS-20',      8, 13, 15, INTERVAL '3 days'),
  -- VM003 (offline, slot 12 empty)
  ('VM003', 'EVA-DAY-12',     1,  2, 10, INTERVAL '6 days'),
  ('VM003', 'PADS-NIGHT-8',   2,  1, 10, INTERVAL '6 days'),
  ('VM003', 'LINERS-20',      3,  6, 15, INTERVAL '6 days'),
  ('VM003', 'TAMP-NORMAL-8',  4,  4, 15, INTERVAL '6 days'),
  ('VM003', 'TAMP-SUPER-8',   5,  3, 15, INTERVAL '6 days'),
  ('VM003', 'WIPES-INT-15',   6,  7, 15, INTERVAL '6 days'),
  ('VM003', 'PREG-TEST-1',    7,  2, 15, INTERVAL '6 days'),
  ('VM003', 'EVA-DAY-12',     8,  5, 15, INTERVAL '6 days'),
  ('VM003', 'PADS-NIGHT-8',   9,  4, 15, INTERVAL '6 days'),
  ('VM003', 'LINERS-20',     10,  9, 15, INTERVAL '6 days'),
  ('VM003', 'TAMP-NORMAL-8', 11,  6, 15, INTERVAL '6 days')
) AS v(serial_number, sku, slot_index, current_stock, max_capacity, restocked_ago)
JOIN public.vending_machines m ON m.serial_number = v.serial_number
JOIN public.products p ON p.sku = v.sku;

-- Recent orders in every status. Product fields are denormalized copies, as
-- the order API writes them; machine_command stays NULL like real orders.
INSERT INTO public.orders (
  machine_id, machine_product_id, status, date_paid, amount_paid,
  product_name, product_sku, product_category, slot_index, created_at
)
SELECT
  m.id, mp.id, v.status::public.order_status,
  CASE WHEN v.status = 'paid' THEN NOW() - v.ago END,
  CASE WHEN v.status = 'paid' THEN p.price END,
  p.name, p.sku, p.category, mp.slot_index, NOW() - v.ago
FROM (VALUES
  ('VM001', 1, 'paid',      INTERVAL '25 minutes'),
  ('VM001', 3, 'paid',      INTERVAL '1 hour'),
  ('VM002', 1, 'paid',      INTERVAL '2 hours'),
  ('VM001', 4, 'paid',      INTERVAL '3 hours'),
  ('VM001', 2, 'created',   INTERVAL '4 hours'),
  ('VM002', 6, 'failed',    INTERVAL '5 hours'),
  ('VM001', 8, 'cancelled', INTERVAL '6 hours'),
  ('VM001', 7, 'paid',      INTERVAL '1 day'),
  ('VM002', 2, 'paid',      INTERVAL '1 day 3 hours'),
  ('VM002', 3, 'paid',      INTERVAL '2 days'),
  ('VM001', 6, 'paid',      INTERVAL '3 days')
) AS v(serial_number, slot_index, status, ago)
JOIN public.vending_machines m ON m.serial_number = v.serial_number
JOIN public.machine_products mp ON mp.machine_id = m.id AND mp.slot_index = v.slot_index
JOIN public.products p ON p.id = mp.product_id;

-- Daily sales for the last 90 days, for the dashboard charts. Counts come
-- from a hash of the day and slot, so every reseed produces the same numbers;
-- day pads sell most, pregnancy tests least.
INSERT INTO public.product_sales_by_day (day, machine_id, product_id, num_sales, amount)
SELECT day, machine_id, product_id, num_sales, num_sales * price
FROM (
  SELECT
    d::date AS day,
    mp.machine_id,
    mp.product_id,
    p.price,
    (abs(hashtext(d::date::text || ':' || mp.id)) % (
      CASE p.category
        WHEN 'Дневные прокладки' THEN 6
        WHEN 'Ежедневные прокладки' THEN 5
        WHEN 'Ночные прокладки' THEN 4
        WHEN 'Тампоны' THEN 3
        ELSE 2
      END
    )) AS num_sales
  FROM generate_series(CURRENT_DATE - 90, CURRENT_DATE - 1, INTERVAL '1 day') AS d
  CROSS JOIN public.machine_products mp
  JOIN public.products p ON p.id = mp.product_id
) AS sales
WHERE num_sales > 0;

-- Today's sales match today's paid orders above.
INSERT INTO public.product_sales_by_day (day, machine_id, product_id, num_sales, amount)
SELECT CURRENT_DATE, o.machine_id, mp.product_id, count(*), sum(o.amount_paid)
FROM public.orders o
JOIN public.machine_products mp ON mp.id = o.machine_product_id
WHERE o.status = 'paid' AND o.created_at::date = CURRENT_DATE
GROUP BY o.machine_id, mp.product_id;

-- Update machine last_seen timestamps
UPDATE public.vending_machines SET last_seen = NOW() WHERE status = 'online';
UPDATE public.vending_machines SET last_seen = NOW() - INTERVAL '1 day' WHERE status = 'offline';

-- Display summary
SELECT
  'Products created' as info,
  COUNT(*) as count
FROM public.products
UNION ALL
SELECT
  'Vending machines created',
  COUNT(*)
FROM public.vending_machines
UNION ALL
SELECT
  'Machine products loaded',
  COUNT(*)
FROM public.machine_products
UNION ALL
SELECT
  'Orders created',
  COUNT(*)
FROM public.orders
UNION ALL
SELECT
  'Product sales by day created',
  COUNT(*)
FROM public.product_sales_by_day;
