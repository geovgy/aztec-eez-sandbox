// Keep in sync with SourceRouter.MAX_ROWS and LocalBatchBuilder.
export const MAX_CROSSINGS = 16;
// Keep in sync with LocalRoutes and SourceRouter.begin.
export const MAX_PAYLOAD_BYTES = 16 * 31;
export const CUSTOM_PROTOCOL_VERSION = 22;

// Anvil funds 20 development accounts. The first peer uses account 6 and
// account 7 is reserved for joint posting. Each further peer needs its own.
export const FUNDED_ACCOUNTS = 20;
export const PEER_PUBLISHERS = [6, ...Array.from({ length: FUNDED_ACCOUNTS - 8 }, (_, i) => i + 8)];
