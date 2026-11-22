-- Physical shelf layout per machine: a JSON array of shelves, top to bottom,
-- each an array of slot numbers, left to right. It is the source of the XP
-- motor address (row = shelf position, column = position on the shelf) and of
-- the kiosk's product grid. Verified on the first machine: two single-coil
-- shelves, then three shelves with two coils each.
ALTER TABLE vending_machines
  ADD COLUMN shelf_layout jsonb NOT NULL
    DEFAULT '[[1],[2],[3,4],[5,6],[7,8]]'::jsonb
    CHECK (jsonb_typeof(shelf_layout) = 'array');

-- Motor address of a slot in a layout as 'row.col' (1-based), or NULL.
CREATE OR REPLACE FUNCTION shelf_layout_slot_address(layout jsonb, slot_index bigint)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT r.ord || '.' || c.ord
  FROM jsonb_array_elements(layout) WITH ORDINALITY AS r(shelf, ord),
       jsonb_array_elements(r.shelf) WITH ORDINALITY AS c(value, ord)
  WHERE c.value = to_jsonb(slot_index)
  LIMIT 1
$$;

-- num_slots is derived from the layout so the two can never disagree,
-- whoever writes the row (admin, Studio, 1C). A layout change may not move a
-- slot that holds a product to another coil (or remove it): the product stays
-- attached to its slot number and would be dispensed from the wrong coil.
CREATE OR REPLACE FUNCTION vending_machines_sync_num_slots()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  moved text;
BEGIN
  NEW.num_slots := (
    SELECT count(*)
    FROM jsonb_array_elements(NEW.shelf_layout) AS shelf,
         jsonb_array_elements(shelf) AS slot
  );

  IF TG_OP = 'UPDATE' AND NEW.shelf_layout IS DISTINCT FROM OLD.shelf_layout THEN
    SELECT string_agg(mp.slot_index::text, ', ' ORDER BY mp.slot_index)
    INTO moved
    FROM machine_products mp
    WHERE mp.machine_id = NEW.id
      AND mp.product_id IS NOT NULL
      AND shelf_layout_slot_address(OLD.shelf_layout, mp.slot_index)
          IS DISTINCT FROM
          shelf_layout_slot_address(NEW.shelf_layout, mp.slot_index);

    IF moved IS NOT NULL THEN
      RAISE EXCEPTION 'Shelf layout change moves or removes slots with products: %', moved;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER vending_machines_sync_num_slots
  BEFORE INSERT OR UPDATE OF shelf_layout, num_slots ON vending_machines
  FOR EACH ROW
  EXECUTE FUNCTION vending_machines_sync_num_slots();

-- Existing machines get the default layout; recompute their num_slots.
UPDATE vending_machines SET shelf_layout = shelf_layout;
