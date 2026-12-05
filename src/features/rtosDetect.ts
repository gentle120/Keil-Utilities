import type { KeilTarget } from '../KeilProjectDocument';

export type CortexRtos = 'FreeRTOS' | 'RTX5' | 'ThreadX' | 'Zephyr';

/**
 * Best-effort RTOS inference from the native target membership.  Cortex-Debug
 * only needs the RTOS family for its task-aware views; an uncertain target is
 * better left as "no RTOS" than pointed at the wrong decoder.
 */
export function detectRtos(target: KeilTarget): CortexRtos | undefined {
    const names = [
        ...(target.rte ?? []).map(file => `${file.component ?? ''} ${file.path ?? ''}`),
        ...(target.groups ?? []).flatMap(group => [group.name, ...(group.files ?? []).map(file => file.path ?? '')])
    ].join(' ');

    if (/(?:^|[\\/ _-])freertos(?:[\\/ _.-]|$)|FreeRTOSConfig/i.test(names)) return 'FreeRTOS';
    if (/(?:^|[\\/ _-])rtx5(?:[\\/ _.-]|$)|RTX_Config|rtx_os|cmsis_os2/i.test(names)) return 'RTX5';
    if (/(?:^|[\\/ _-])threadx(?:[\\/ _.-]|$)|tx_api/i.test(names)) return 'ThreadX';
    if (/(?:^|[\\/ _-])zephyr(?:[\\/ _.-]|$)/i.test(names)) return 'Zephyr';
    return undefined;
}