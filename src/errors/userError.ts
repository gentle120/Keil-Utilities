import type { TextKey } from '../strings';

/** A failure whose message is resolved lazily from the current UI language. */
export class UserError extends Error {
    constructor(readonly key: TextKey) {
        super(key);
    }
}