/**
 * Questions in a terminal. Interactive when stdin is a TTY (or BUILDEE_FORCE_TTY=1, for tests that
 * type answers through a pipe). Answers are read line by line, so piped answers work in order.
 */
import readline from "node:readline";

export function interactive() {
  return !!process.stdin.isTTY || process.env.BUILDEE_FORCE_TTY === "1";
}

export function createPrompter() {
  let rl = null;
  const lines = [];
  const waiting = [];
  let closed = false;
  const start = () => {
    if (rl) return;
    rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on("line", (line) => (waiting.length ? waiting.shift()(line) : lines.push(line)));
    rl.on("close", () => {
      closed = true;
      while (waiting.length) waiting.shift()("");
    });
  };
  const nextLine = () => {
    start();
    if (lines.length) return Promise.resolve(lines.shift());
    if (closed) return Promise.resolve("");
    return new Promise((resolve) => waiting.push(resolve));
  };
  return {
    /** Ask; Enter gives `fallback`. */
    async ask(question, fallback = "") {
      process.stdout.write(`${question}${fallback ? ` [${fallback}]` : ""}: `);
      const answer = (await nextLine()).trim();
      if (!process.stdin.isTTY) process.stdout.write("\n");
      return answer || fallback;
    },
    /** Pick one of `choices` (by number or value). */
    async choose(question, choices, fallback) {
      process.stdout.write(`${question}\n`);
      choices.forEach((c, i) => process.stdout.write(`  ${i + 1}. ${c.label}\n`));
      for (;;) {
        const answer = (await this.ask("Choose", fallback ? String(choices.findIndex((c) => c.value === fallback) + 1) : "")).toLowerCase();
        const byNumber = choices[Number(answer) - 1];
        const byValue = choices.find((c) => c.value === answer);
        if (byNumber || byValue) return (byNumber ?? byValue).value;
        if (closed && !lines.length) return fallback;
        process.stdout.write(`Answer 1-${choices.length}.\n`);
      }
    },
    async confirm(question) {
      const answer = (await this.ask(`${question} (y/N)`)).toLowerCase();
      return answer === "y" || answer === "yes";
    },
    close() {
      rl?.close();
    },
  };
}
