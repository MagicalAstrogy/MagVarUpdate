import { initCheck } from '@/function/initvar/variable_init';
import { useDataStore } from '@/store';
import { controlledStoppableEventOn } from '@/util';
import { watch } from 'vue';

export async function initInitvar() {
    const stop_list: Array<() => void> = [];

    const store = useDataStore();
    if (store.should_enable) {
        await initCheck();
    }
    stop_list.push(controlledStoppableEventOn(tavern_events.GENERATION_STARTED, initCheck));
    stop_list.push(controlledStoppableEventOn(tavern_events.MESSAGE_SENT, initCheck));

    stop_list.push(
        watch(
            () => store.should_enable && store.settings.兼容性.强制使用推荐的世界书全局设置,
            (enabled, _previous, onCleanup) => {
                if (enabled) onCleanup(updateLorebookSettings());
            },
            { immediate: true }
        )
    );

    return () => {
        stop_list.forEach(stop => stop());
    };
}

export function updateLorebookSettings() {
    /*
     * Ref:https://github.com/lolo-desu/lolocard/blob/master/src/%E6%97%A5%E8%AE%B0%E7%BB%9C%E7%BB%9C/%E8%84%9A%E6%9C%AC/%E8%B0%83%E6%95%B4%E4%B8%96%E7%95%8C%E4%B9%A6%E5%85%A8%E5%B1%80%E8%AE%BE%E7%BD%AE.ts
     */
    const dst_setting: Partial<LorebookSettings> = {
        scan_depth: 2,
        context_percentage: 100,
        budget_cap: 0,
        min_activations: 0,
        max_depth: 0,
        max_recursion_steps: 0,

        insertion_strategy: 'character_first',

        include_names: false,
        recursive: true,
        case_sensitive: false,
        match_whole_words: false,
        use_group_scoring: false,
        overflow_alert: false,
    };
    const settings = _.pick(getLorebookSettings(), Object.keys(dst_setting));
    if (!_.isEqual(settings, dst_setting)) {
        setLorebookSettings(dst_setting);
    }
    return () => {
        setLorebookSettings(settings);
    };
}
