/**
 * Runs `run` in a later turn of the page, after what is already waiting there, and returns a way to call it off.
 * A message, not a timer: a browser holds a chain of timers back by 4 ms each, and to a second each in a hidden tab.
 */
export function nextTurn(run: () => void): () => void {
  const { port1, port2 } = new MessageChannel();
  const close = () => {
    port1.onmessage = null;
    port1.close();
    port2.close();
  };
  port1.onmessage = () => {
    close();
    run();
  };
  port2.postMessage(null);
  return close;
}
