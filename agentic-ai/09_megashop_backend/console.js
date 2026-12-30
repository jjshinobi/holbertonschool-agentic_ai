// One event, one console line (BR4). Shared by the webhook and the Worker.

// Resolves once the line is written and rejects if it cannot be. console.log would hide the failure,
// and BR1 forbids answering 200 without a trace.
export function writeEvent(outcome, receiptId, details) {
  const line = `time=${new Date().toISOString()} outcome=${outcome} receiptId=${receiptId} ${details}\n`;
  return new Promise((resolve, reject) => {
    process.stdout.write(line, (err) => (err ? reject(err) : resolve()));
  });
}

export function cutText(text, maxLength) {
  return [...text].slice(0, maxLength).join('');
}

// JSON.stringify leaves some control, invisible, and line-separator characters unescaped.
export function quote(text) {
  return JSON.stringify(text).replace(
    /[\p{C}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${char.codePointAt(0).toString(16)}}`,
  );
}

// writeEvent reports a failed write to its caller; without a listener the same failure would also
// stop the process.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
