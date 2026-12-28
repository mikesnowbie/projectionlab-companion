import { createInterface } from "readline";
import { Writable } from "stream";

/** Questions on the terminal. Tests pass their own. */
export interface Prompt {
  say(text: string): void;
  ask(question: string): Promise<string>;
  /** Like ask, but nothing typed or pasted is shown. */
  askHidden(question: string): Promise<string>;
}

export function terminalPrompt(): Prompt {
  if (!process.stdin.isTTY) throw new Error("Run this in a terminal: it asks questions.");
  const ask = (question: string, hidden: boolean) =>
    new Promise<string>((resolve, reject) => {
      const output = new Writable({
        write(chunk, _enc, done) {
          if (!hidden) process.stderr.write(chunk);
          done();
        },
      });
      if (hidden) process.stderr.write(question);
      const rl = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
      let answered = false;
      rl.on("SIGINT", () => rl.close());
      rl.on("close", () => {
        if (hidden || !answered) process.stderr.write("\n");
        if (!answered) reject(new Error("Stopped."));
      });
      // Readline redraws its line, so it must know the question or it erases it.
      rl.question(hidden ? "" : `${question} `, (answer) => {
        answered = true;
        rl.close();
        resolve(answer.trim());
      });
    });
  return { say: (t) => void process.stderr.write(t + "\n"), ask: (q) => ask(q, false), askHidden: (q) => ask(q + " ", true) };
}

export async function yes(prompt: Prompt, question: string, fallback = true): Promise<boolean> {
  for (;;) {
    const a = (await prompt.ask(`${question} [${fallback ? "Y/n" : "y/N"}]`)).toLowerCase();
    if (!a) return fallback;
    if (a === "y" || a === "yes") return true;
    if (a === "n" || a === "no") return false;
  }
}
