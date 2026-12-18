export type TerminalWrite = (data: string, binary: boolean) => Promise<void>;

type Chunk = { data: string; binary: boolean };

export class TerminalInput {
  private queue: Chunk[] = [];
  private sending = false;
  private closed = false;

  constructor(private readonly write: TerminalWrite, private readonly onError: (error: unknown) => void) {}

  send(data: string, binary = false) {
    if (this.closed || !data) return;
    const last = this.queue.at(-1);
    if (last && last.binary === binary) last.data += data;
    else this.queue.push({ data, binary });
    void this.flush();
  }

  close() {
    this.closed = true;
    this.queue = [];
  }

  private async flush() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (!this.closed && this.queue.length) {
        const chunk = this.queue.shift()!;
        try { await this.write(chunk.data, chunk.binary); }
        catch (error) { if (!this.closed) this.onError(error); }
      }
    } finally {
      this.sending = false;
    }
  }
}
