import { layoutWidths, type FormLayout, type LayoutCell } from '@suzubase/shared-types';

type Row = FormLayout[number];

export type CanvasSource =
  | { kind: 'field'; id: string }
  | { kind: 'row'; id: string }
  | { kind: 'group'; id: string };

export type CanvasTarget =
  | { kind: 'gap'; before?: string; group?: string }
  | { kind: 'edge'; row: string; field?: string; side: 'before' | 'after' }
  | { kind: 'group'; group: string; row: string };

export function widthOf(cells: LayoutCell[]) {
  return cells.reduce((total, cell) => total + cell.width, 0);
}

function restoreGroupHeaders(previous: FormLayout, rows: FormLayout): FormLayout {
  const groupedHeaders = new Set(rows.filter(({ cells }) => cells.length).map(({ groupFieldId }) => groupFieldId));
  const result = rows
    .map((row) => ({ ...row, cells: row.cells.filter(({ fieldId }) => !groupedHeaders.has(fieldId)) }))
    .filter(({ cells }) => cells.length);
  for (const [index, { groupFieldId }] of previous.entries()) {
    if (!groupFieldId || result.some((row) => row.groupFieldId === groupFieldId ||
      row.cells.some(({ fieldId }) => fieldId === groupFieldId))) continue;
    result.splice(index, 0, { id: crypto.randomUUID(), cells: [{ fieldId: groupFieldId, width: 12 }] });
  }
  return result;
}

export function moveCanvasItem(rows: FormLayout, source: CanvasSource, target: CanvasTarget, groupIds: Set<string>) {
  const rowIndex = rows.findIndex((row) => source.kind === 'field' ? row.cells.some(({ fieldId }) => fieldId === source.id)
    : source.kind === 'row' ? row.id === source.id : row.groupFieldId === source.id);
  if (rowIndex < 0 || target.kind === 'edge' && target.field === source.id) return { rows, spilled: false };
  const original = rows[rowIndex];
  const destination = target.kind === 'gap' ? target.before : target.row;
  const moved = source.kind === 'group' ? rows.filter(({ groupFieldId }) => groupFieldId === source.id) : [original];
  const movingRows = new Set(moved.map(({ id }) => id));
  if (source.kind !== 'field' && destination && movingRows.has(destination)) return { rows, spilled: false };
  let spilled = false;
  let next = rows.map((row) => ({ ...row, cells: [...row.cells] }));
  const position = destination ? next.findIndex(({ id }) => destination === id) : next.length;
  if (position < 0) return { rows, spilled };
  const group = target.kind === 'edge' ? next[position].groupFieldId : target.group;

  if (source.kind === 'field') {
    const cell = original.cells.find(({ fieldId }) => fieldId === source.id)!;
    if (groupIds.has(cell.fieldId) && target.kind !== 'gap') return { rows, spilled };
    next[rowIndex].cells = original.cells.filter(({ fieldId }) => fieldId !== source.id);
    if (target.kind === 'gap' || target.kind === 'group') {
      next.splice(position, 0, { id: crypto.randomUUID(), groupFieldId: groupIds.has(cell.fieldId) ? undefined : group, cells: [cell] });
    } else {
      const destinationRow = next[position];
      const index = target.field ? destinationRow.cells.findIndex(({ fieldId }) => fieldId === target.field) : -1;
      destinationRow.cells.splice(index < 0 ? target.side === 'before' ? 0 : destinationRow.cells.length
        : index + Number(target.side === 'after'), 0, cell);
      if (widthOf(destinationRow.cells) > 12) {
        const retained = destinationRow.cells.slice(0, 4);
        if (!retained.some(({ fieldId }) => fieldId === cell.fieldId)) retained[3] = cell;
        const overflow = destinationRow.cells.filter((entry) => !retained.includes(entry));
        const width = layoutWidths.filter((size) => size * retained.length <= 12).at(-1)!;
        destinationRow.cells = retained.map((entry) => ({ ...entry, width }));
        if (overflow.length) {
          next.splice(position + 1, 0, { id: crypto.randomUUID(), groupFieldId: group, cells: overflow });
          spilled = true;
        }
      }
    }
  } else {
    if (source.kind === 'group' && target.kind !== 'gap') return { rows, spilled };
    const entries = source.kind === 'group' ? moved : moved.map((row) => ({
      ...row, groupFieldId: row.cells.some(({ fieldId }) => groupIds.has(fieldId)) ? undefined : group,
    }));
    next.splice(position, 0, ...entries);
    next = next.filter((row, index) => index >= position && index < position + entries.length || !movingRows.has(row.id));
  }
  return { rows: restoreGroupHeaders(rows, next), spilled };
}

export function insertCanvasField(rows: FormLayout, fieldId: string, target: CanvasTarget, groupIds: Set<string>) {
  const effectiveTarget: CanvasTarget = groupIds.has(fieldId) && target.kind !== 'gap'
    ? { kind: 'gap', before: target.row }
    : target;
  const appended: FormLayout = [...rows, { id: crypto.randomUUID(), cells: [{ fieldId, width: 12 }] }];
  return moveCanvasItem(appended, { kind: 'field', id: fieldId }, effectiveTarget, groupIds);
}

export function resizeCanvasField(rows: FormLayout, row: Row, field: string, width: LayoutCell['width']) {
  const cells = row.cells.map((cell) => cell.fieldId === field ? { ...cell, width } : cell);
  const retained = [...cells];
  const overflow: LayoutCell[] = [];
  while (widthOf(retained) > 12) {
    const index = retained.findLastIndex(({ fieldId }) => fieldId !== field);
    overflow.unshift(...retained.splice(index, 1));
  }
  return {
    spilled: overflow.length > 0,
    rows: rows.flatMap((entry) => entry !== row ? [entry] : [
      { ...row, cells: retained },
      ...(overflow.length ? [{ id: crypto.randomUUID(), groupFieldId: row.groupFieldId, cells: overflow }] : []),
    ]),
  };
}

export function changeCanvasGroup(rows: FormLayout, row: Row, groupFieldId?: string) {
  if (row.groupFieldId === groupFieldId) return rows;
  const updated = rows
    .map((entry) => ({
      ...entry,
      groupFieldId: entry === row ? groupFieldId : entry.groupFieldId,
      cells: groupFieldId ? entry.cells.filter(({ fieldId }) => fieldId !== groupFieldId) : entry.cells,
    }));
  // Group members render under their first header, so insert newly assigned rows beside that header.
  const index = groupFieldId ? updated.findLastIndex((entry, index) => rows[index] !== row && entry.groupFieldId === groupFieldId) : -1;
  if (index >= 0) {
    const sourceIndex = rows.indexOf(row);
    const [entry] = updated.splice(sourceIndex, 1);
    updated.splice(index + Number(sourceIndex > index), 0, entry);
  }
  return restoreGroupHeaders(rows, updated);
}
