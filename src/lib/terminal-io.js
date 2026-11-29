'use strict';
// The questions of `arw project onboard` on a terminal, or on a pipe.
// Lines are queued as they arrive: a pipe delivers every answer and then EOF
// while a model call is still running between two questions, and those
// answers must still be there when the next question is asked. Only an empty
// queue after EOF is an error, never an answer: nothing runs or is written
// on a guess.
const readline = require('node:readline');

function terminalIo({ input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, output });
  const queue = []; // lines read and not yet asked for
  const waiters = []; // questions waiting for a line
  let closed = false;
  const eof = () => Object.assign(new Error('input closed before the questions were answered'), { code: 'ONBOARD_ABORTED' });
  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(line);
    else queue.push(line);
  });
  rl.on('close', () => {
    closed = true;
    for (const waiter of waiters.splice(0)) waiter.reject(eof());
  });
  rl.on('SIGINT', () => rl.close()); // Ctrl+C stops the onboarding: nothing is written

  const next = (text) => {
    if (queue.length) {
      output.write(`${text}\n`);
      return Promise.resolve(queue.shift());
    }
    if (closed) return Promise.reject(eof());
    rl.setPrompt(text);
    rl.prompt();
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  };

  return {
    async ask(text, def = '') {
      const answer = (await next(`${text}${def ? ` [${def}]` : ''}\n> `)).trim();
      return answer === '' ? def : answer;
    },
    async confirm(text, def = false) {
      const answer = (await next(`${text} `)).trim().toLowerCase();
      return answer === '' ? def : ['y', 'yes'].includes(answer);
    },
    print: (text) => console.log(text),
    close: () => rl.close(),
  };
}

module.exports = { terminalIo };
