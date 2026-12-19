import type { Hex } from 'viem';

// One slot on the sandbox's Aztec v6 network. A slower private prover
// may get a longer total budget. Ready proofs still get at most one slot.
export const SLOT_MS = 72_000;

export type ProofClock = {
  mode: 'native' | 'simulate';
  archive: Hex;
  parentBlock: Hex;
  start: number;
  window: number;
  elapsedMs: number;
};

export function checkProofClock(clock: ProofClock, now = Date.now()) {
  const { start, window, elapsedMs } = clock;
  if (!Number.isSafeInteger(start) || start <= 0 || !Number.isSafeInteger(window) || window <= 0 ||
      !Number.isSafeInteger(start + window) || !Number.isSafeInteger(elapsedMs) || elapsedMs < 0 ||
      start + elapsedMs > now || !/^0x[0-9a-f]{64}$/.test(clock.parentBlock)) {
    throw Error('Invalid sealed proof clock');
  }
  if (now >= start + window) throw Error('Aztec proof missed its publication window');
}

// The readiness instant is derived from the sealed proofs, never the
// current submission attempt. Waiting for signatures, the L1 lock and
// trace verification all count against the same deadline on every retry.
export function publicationTiming(proofs: readonly ProofClock[], now = Date.now()) {
  if (!proofs.length) throw Error('Missing proof clocks');
  const { mode, parentBlock } = proofs[0];
  let start = Infinity, ready = 0, deadline = Infinity;
  for (const proof of proofs) {
    checkProofClock(proof, now);
    if (proof.mode !== mode || proof.parentBlock !== parentBlock) throw Error('Inconsistent proof preparation context');
    start = Math.min(start, proof.start);
    ready = Math.max(ready, proof.start + proof.elapsedMs);
    deadline = Math.min(deadline, proof.start + proof.window);
  }
  if (now >= ready + SLOT_MS) throw Error('Ready Aztec proofs missed the builder inclusion window');
  return {
    mode, parentBlock, archives: proofs.map(p => p.archive), start, ready, checked: now,
    deadline: Math.min(deadline, ready + SLOT_MS), preparationMs: ready - start,
    inclusionMs: now - ready, totalMs: now - start, withinSlot: now - start < SLOT_MS,
  };
}

export type PublicationTiming = ReturnType<typeof publicationTiming>;
