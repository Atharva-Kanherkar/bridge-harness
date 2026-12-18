const PRIVATE_MODE_SCAN_TAIL_LIMIT = 4096;
export class TerminalMouseModeMirror {
    scanTail = '';
    trackingModeState = 'none';
    sgrMouseModeState = false;
    sgrMousePixelsModeState = false;
    get mouseTrackingMode() {
        return this.trackingModeState;
    }
    get sgrMouseMode() {
        return this.sgrMouseModeState;
    }
    get sgrMousePixelsMode() {
        return this.sgrMousePixelsModeState;
    }
    scan(data) {
        if (this.scanTail.length === 0 &&
            !data.includes('\x1b[?') &&
            !data.includes('\x1bc') &&
            !data.includes('\x9b')) {
            this.scanTail = this.extractScanTail(data);
            return;
        }
        const input = this.scanTail.length === 0 ? data : this.scanTail + data;
        this.scanTail = this.extractScanTail(input);
        // oxlint-disable-next-line no-control-regex -- terminal escape sequences require control chars
        const privateModeRe = /\x1bc|\x1b\[\?([0-9;]+)([hl])|\x9b\?([0-9;]+)([hl])/g;
        let match;
        while ((match = privateModeRe.exec(input)) !== null) {
            if (match[0] === '\x1bc') {
                this.trackingModeState = 'none';
                this.sgrMouseModeState = false;
                this.sgrMousePixelsModeState = false;
                continue;
            }
            const params = match[1] ?? match[3];
            const enabled = (match[2] ?? match[4]) === 'h';
            for (const rawParam of params.split(';')) {
                if (rawParam === '') {
                    continue;
                }
                const param = Number(rawParam);
                if (!Number.isInteger(param)) {
                    continue;
                }
                if (param === 9) {
                    this.trackingModeState = enabled ? 'x10' : 'none';
                }
                if (param === 1000) {
                    this.trackingModeState = enabled ? 'vt200' : 'none';
                }
                if (param === 1002) {
                    this.trackingModeState = enabled ? 'drag' : 'none';
                }
                if (param === 1003) {
                    this.trackingModeState = enabled ? 'any' : 'none';
                }
                if (param === 1006) {
                    this.sgrMouseModeState = enabled;
                    this.sgrMousePixelsModeState = false;
                }
                if (param === 1016) {
                    this.sgrMouseModeState = false;
                    this.sgrMousePixelsModeState = enabled;
                }
            }
        }
    }
    extractScanTail(input) {
        const start = Math.max(input.lastIndexOf('\x1b'), input.lastIndexOf('\x9b'));
        if (start === -1) {
            return '';
        }
        const tail = input.slice(start);
        if (tail.length > PRIVATE_MODE_SCAN_TAIL_LIMIT) {
            return '';
        }
        if (tail === '\x1b' || tail === '\x1b[' || tail === '\x9b') {
            return tail;
        }
        if (tail.startsWith('\x1b[?')) {
            return this.isIncompleteParams(tail.slice(3)) ? tail : '';
        }
        if (tail.startsWith('\x9b?')) {
            return this.isIncompleteParams(tail.slice(2)) ? tail : '';
        }
        return '';
    }
    isIncompleteParams(params) {
        return /^[0-9;]*$/.test(params);
    }
}
