import { initInitvar } from '@/function/initvar';
import { useDataStore } from '@/store';
import { nextTick } from 'vue';

jest.mock('@/function/initvar/variable_init', () => ({ initCheck: jest.fn() }));

const readSettings = jest.fn();
const writeSettings = jest.fn();

beforeEach(() => {
    _.unset(SillyTavern.extensionSettings, 'mvu_settings');
    readSettings.mockReset();
    writeSettings.mockReset();
    Object.assign(globalThis, {
        getLorebookSettings: readSettings,
        setLorebookSettings: writeSettings,
    });
    useDataStore().should_enable = true;
});

test('applies the default and restores the settings from each activation', async () => {
    readSettings.mockReturnValue({ scan_depth: 7, selected_global_lorebooks: ['book'] });
    const store = useDataStore();
    const stop = await initInitvar();
    expect(writeSettings).toHaveBeenLastCalledWith(expect.objectContaining({ scan_depth: 2 }));

    store.settings.兼容性.强制使用推荐的世界书全局设置 = false;
    await nextTick();
    expect(writeSettings).toHaveBeenLastCalledWith({ scan_depth: 7 });

    readSettings.mockReturnValue({ scan_depth: 5 });
    store.settings.兼容性.强制使用推荐的世界书全局设置 = true;
    await nextTick();
    expect(writeSettings).toHaveBeenLastCalledWith(expect.objectContaining({ scan_depth: 2 }));
    stop();
    expect(writeSettings).toHaveBeenLastCalledWith({ scan_depth: 5 });
});

test('keeps global lorebook settings untouched when the saved switch is off', async () => {
    _.set(SillyTavern.extensionSettings, 'mvu_settings.兼容性.强制使用推荐的世界书全局设置', false);
    useDataStore()._reload_settings();
    const stop = await initInitvar();
    stop();
    expect(readSettings).not.toHaveBeenCalled();
    expect(writeSettings).not.toHaveBeenCalled();
});
