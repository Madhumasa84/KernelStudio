export const PULL_INPUT_BATCH_MS = 100;
const MAX_BUFFER_CHARS = 4096;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export class TerminalInputBatcher {
  private buffer = "";
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly send: (data: string) => void) {}

  push(data: string) {
    if (!data) return;
    this.buffer += data;
    if (data.length > 1 || this.buffer.length >= MAX_BUFFER_CHARS || CONTROL.test(data)) {
      this.flush();
    } else if (this.timer === undefined) {
      this.timer = setTimeout(() => this.flush(), PULL_INPUT_BATCH_MS);
    }
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.buffer) return;
    const data = this.buffer;
    this.buffer = "";
    this.send(data);
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.buffer = "";
  }
}
