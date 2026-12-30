// Asks the operator at the Worker's terminal for a decision (S9, C13).
import { createInterface } from 'node:readline/promises';

const QUESTION = 'Apply this refund? Type y or n, then press Enter:\n';

// Returns undefined without an interactive terminal: input from a pipe or file is not a person (BR14).
export function openTerminal() {
  if (!process.stdin.isTTY) return undefined;
  // One interface for the life of the Worker: it reads and drops whatever is typed while no question is
  // open, so that cannot answer the next one (AC9.6). `terminal: false` leaves editing and Ctrl+C to the
  // terminal itself and keeps control codes out of the logs.
  const readline = createInterface({ input: process.stdin, output: process.stdout, terminal: false });

  return {
    onClose: (listener) => readline.once('close', listener),
    // Resolves to true for y and false for n. `describe` writes what the question is about; it is repeated
    // after any other answer, so an operator who connects later can press Enter to see it. Rejects when
    // `signal` is aborted.
    async ask(describe, signal) {
      for (;;) {
        await describe();
        const answer = (await readline.question(QUESTION, { signal })).trim().toLowerCase();
        if (answer === 'y') return true;
        if (answer === 'n') return false;
      }
    },
  };
}
