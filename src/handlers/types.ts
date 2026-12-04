import type { CommandMessage } from '../protocol/commandMessage';

/* Handlers own an action completely: returning here ends dispatch, so an action may only
 * join the table when the old receive() branch had no fall-through past its guards
 * (e.g. "language" stayed in receive() because an invalid value continues into the
 * snapshot-scoped branch further down). */
export type ActionHandler = (message: CommandMessage, fromView: boolean) =>
    void | boolean | Promise<void | boolean>;

export type HandlerTable = Readonly<Record<string, ActionHandler>>;
