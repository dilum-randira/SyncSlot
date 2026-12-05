import { randomUUID } from 'node:crypto';

export function createRoomStore(database) {
  const byId = database.prepare('SELECT id, name, capacity, location FROM rooms WHERE id = ?');
  const list = database.prepare('SELECT id, name, capacity, location FROM rooms ORDER BY name, location, id');
  const create = database.prepare(`
    INSERT INTO rooms (id, name, capacity, location)
    SELECT ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM customers WHERE id = ? AND role = 'operator')
    RETURNING id, name, capacity, location
  `);
  const update = database.prepare(`
    UPDATE rooms SET name = ?, capacity = ?, location = ?
    WHERE id = ? AND EXISTS (SELECT 1 FROM customers WHERE id = ? AND role = 'operator')
    RETURNING id, name, capacity, location
  `);

  return {
    list: () => list.all(),
    get: (id) => byId.get(id),
    create({ name, capacity, location }, operatorId) {
      return create.get(randomUUID(), name, capacity, location, operatorId);
    },
    update(id, { name, capacity, location }, operatorId) {
      return update.get(name, capacity, location, id, operatorId);
    },
  };
}
