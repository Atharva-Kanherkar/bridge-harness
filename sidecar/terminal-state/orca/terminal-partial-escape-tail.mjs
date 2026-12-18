import { classifyTerminalEscapeIntroducer } from './terminal-escape-introducer.mjs';
const ESC = 0x1b;
const CAN = 0x18;
const SUB = 0x1a;
const BEL = 0x07;
export const MAX_PARTIAL_ESCAPE_TAIL_LENGTH = 4096;
function stateAfterEscByte(code) {
    switch (classifyTerminalEscapeIntroducer(code)) {
        case 'csi':
            return 'csi';
        case 'osc':
            return 'osc';
        case 'string':
            return 'string';
        case 'intermediate':
            return 'escIntermediate';
        case 'execute':
            return 'esc';
        case 'final':
            return 'ground';
    }
}
export function extractPartialEscapeTail(stream) {
    let state = 'ground';
    let start = 0;
    for (let i = 0; i < stream.length; i++) {
        if (state === 'ground') {
            const escape = stream.charCodeAt(i) === ESC ? i : stream.indexOf('\x1b', i);
            if (escape === -1) {
                return '';
            }
            start = escape;
            i = escape;
            state = 'esc';
            continue;
        }
        const code = stream.charCodeAt(i);
        if (code === ESC &&
            state !== 'osc' &&
            state !== 'string' &&
            state !== 'oscEsc' &&
            state !== 'stringEsc') {
            start = i;
            state = 'esc';
            continue;
        }
        if ((code === CAN || code === SUB) && (state === 'esc' || state === 'escIntermediate')) {
            state = 'ground';
            continue;
        }
        switch (state) {
            case 'esc':
                state = stateAfterEscByte(code);
                break;
            case 'escIntermediate':
                if (code >= 0x30 && code <= 0x7e) {
                    state = 'ground';
                }
                break;
            case 'csi':
                if (code === CAN || code === SUB) {
                    state = 'ground';
                }
                else if (code >= 0x40 && code <= 0x7e) {
                    state = 'ground';
                }
                break;
            case 'osc':
                if (code === BEL || code === CAN || code === SUB) {
                    state = 'ground';
                }
                else if (code === ESC) {
                    state = 'oscEsc';
                }
                break;
            case 'oscEsc':
                if (code === 0x5c) {
                    state = 'ground';
                }
                else {
                    start = code === ESC ? i : i - 1;
                    state =
                        code === ESC ? 'esc' : code === CAN || code === SUB ? 'ground' : stateAfterEscByte(code);
                }
                break;
            case 'string':
                if (code === CAN || code === SUB) {
                    state = 'ground';
                }
                else if (code === ESC) {
                    state = 'stringEsc';
                }
                break;
            case 'stringEsc':
                if (code === 0x5c) {
                    state = 'ground';
                }
                else {
                    start = code === ESC ? i : i - 1;
                    state =
                        code === ESC ? 'esc' : code === CAN || code === SUB ? 'ground' : stateAfterEscByte(code);
                }
                break;
        }
    }
    return state === 'ground' ? '' : stream.slice(start);
}
export function advancePartialEscapeTail(pendingTail, chunk) {
    if (pendingTail.length === 0 && !chunk.includes('\x1b')) {
        return '';
    }
    const tail = extractPartialEscapeTail(pendingTail + chunk);
    return tail.length > MAX_PARTIAL_ESCAPE_TAIL_LENGTH ? '' : tail;
}
