import type { ActionHandler } from '../handlers/types';
import type { CommandAction, CommandMessage } from '../protocol/commandMessage';

/** A table that can only name real protocol actions; values stay optional for staged migration. */
export type CommandHandlerTable = Readonly<Partial<Record<CommandAction, ActionHandler>>>;

export interface RoutedCommand {
    /** The handler's return value; `undefined` means "handled, no boolean result". */
    value: boolean | undefined;
}

/**
 * Typed action table in front of the legacy receive() dispatcher. A hit ends dispatch,
 * matching HandlerTable semantics; a miss returns undefined so the caller can continue.
 */
export class CommandRouter {
    private readonly handlers = new Map<CommandAction, ActionHandler>();

    constructor(...tables: readonly CommandHandlerTable[]) {
        for (const table of tables) {
            for (const [action, handler] of Object.entries(table)) {
                if (handler && !this.handlers.has(action as CommandAction)) {
                    this.handlers.set(action as CommandAction, handler);
                }
            }
        }
    }

    has(action: CommandAction): boolean {
        return this.handlers.has(action);
    }

    actions(): readonly CommandAction[] {
        return [...this.handlers.keys()];
    }

    async dispatch(message: CommandMessage, fromView: boolean): Promise<RoutedCommand | undefined> {
        const handler = this.handlers.get(message.action);
        if (!handler) return undefined;
        const result = await handler(message, fromView);
        return { value: typeof result === 'boolean' ? result : undefined };
    }
}