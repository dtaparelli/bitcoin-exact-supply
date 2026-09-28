import { setTimeout as delay } from 'node:timers/promises';

export const RECOVERY_DELAYS_MS = Object.freeze(Array(7).fill(180000));

export async function waitForRecovery(milliseconds, signal, emit, event) {
  for (let remaining=milliseconds; remaining>0;) {
    signal?.throwIfAborted();
    emit({event,remainingSeconds:remaining/1000});
    const chunk=Math.min(30000,remaining);
    await delay(chunk,undefined,{signal});
    remaining-=chunk;
  }
}
