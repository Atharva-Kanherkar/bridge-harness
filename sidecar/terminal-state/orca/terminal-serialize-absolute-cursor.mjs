export function readSavedCursorRegister(terminal) {
    const core = terminal._core?.buffer;
    if (typeof core?.savedX !== 'number' ||
        typeof core.savedY !== 'number' ||
        typeof core.ybase !== 'number') {
        return null;
    }
    const y = Math.min(Math.max(core.savedY - core.ybase, 0), terminal.rows - 1);
    const x = Math.min(Math.max(core.savedX, 0), terminal.cols - 1);
    const originMode = core.savedOriginMode === true;
    if (x === 0 && y === 0 && !originMode) {
        return null;
    }
    return { x, y, originMode };
}
export function serializeWithAbsoluteCursor(serializer, terminal, opts, savedCursor) {
    const serialized = serializer.serialize(opts);
    if (serialized.length === 0) {
        return serialized;
    }
    return `${serialized}${buildAbsoluteCursorRestoreSequence(terminal, savedCursor)}`;
}
export function buildAbsoluteCursorRestoreSequence(terminal, savedCursor, options = {}) {
    const { cursorX, cursorY } = terminal.buffer.active;
    const terminalWithCore = terminal;
    const buffer = terminalWithCore._core?.buffer;
    const scrollTop = buffer?.scrollTop ?? 0;
    const scrollBottom = buffer?.scrollBottom ?? terminal.rows - 1;
    const originMode = terminalWithCore.modes?.originMode === true;
    const cupCursorY = cursorY - (originMode ? scrollTop : 0);
    const canRestoreCurrentCursor = cursorX >= 0 && cursorX < terminal.cols && cupCursorY >= 0 && cupCursorY < terminal.rows;
    if (!canRestoreCurrentCursor && options.restoreModesWithoutCursor !== true) {
        return '';
    }
    const savedRestore = savedCursor
        ? `\x1b[r\x1b[?6${savedCursor.originMode ? 'h' : 'l'}\x1b[${savedCursor.y + 1};${savedCursor.x + 1}H\x1b7`
        : '';
    const mustRestoreModes = savedCursor != null || options.restoreModesWithoutCursor === true;
    const scrollRegionRestore = mustRestoreModes && (scrollTop !== 0 || scrollBottom !== terminal.rows - 1)
        ? `\x1b[${scrollTop + 1};${scrollBottom + 1}r`
        : '';
    const originModeRestore = mustRestoreModes ? `\x1b[?6${originMode ? 'h' : 'l'}` : '';
    const currentCursorRestore = canRestoreCurrentCursor
        ? `\x1b[${cupCursorY + 1};${cursorX + 1}H`
        : '';
    return `${savedRestore}${scrollRegionRestore}${originModeRestore}${currentCursorRestore}`;
}
