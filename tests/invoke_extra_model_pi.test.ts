/**
 * 测试场景：在模拟捕获和 Pi 运行时的条件下，验证额外模型策略的路由、设置快照、重试、并发与错误脱敏。
 */
jest.mock('@/function/update/pi/prompt_capture', () => ({
    captureGeneratePrompt: jest.fn(),
    captureGenerateRawPrompt: jest.fn(),
}));

jest.mock('@/function/update/pi/runtime', () => ({
    assertPiRuntimeConfiguration: jest.fn(),
    isNonRetryablePiRuntimeError: jest.fn().mockReturnValue(false),
    PiRuntimeError: class PiRuntimeError extends Error {
        readonly name = 'PiRuntimeError';

        constructor(
            readonly code: string,
            message: string,
            readonly retryable = false
        ) {
            super(message);
        }
    },
    runPiRequest: jest.fn(),
}));

jest.mock('@/function/update/pi/controller_registry', () => ({
    beginPiRequestAttempt: jest.fn(() => ({
        signal: new AbortController().signal,
        release: jest.fn(),
    })),
    isPiRequestAbortedError: jest.fn().mockReturnValue(false),
    stopExtraModelRequestById: jest.fn(),
}));

import {
    generateExtraModel,
    invokeExtraModelWithStrategy,
} from '@/function/update/invoke_extra_model';
import {
    captureGeneratePrompt,
    captureGenerateRawPrompt,
    type PromptCaptureResult,
} from '@/function/update/pi/prompt_capture';
import {
    beginPiRequestAttempt,
    isPiRequestAbortedError,
    stopExtraModelRequestById,
} from '@/function/update/pi/controller_registry';
import {
    assertPiRuntimeConfiguration,
    isNonRetryablePiRuntimeError,
    runPiRequest,
    type PiRuntimePreflight,
} from '@/function/update/pi/runtime';
import { i18n } from '@/i18n';
import {
    buildIncrementalRepairPromptTail,
    buildVariablePresetRepairTask,
} from '@/function/update/incremental_repair';
import { variable_update_task } from '@/prompts/variable_update';
import { useDataStore } from '@/store';
import YAML from 'yaml';

const VALID_UPDATE = "<UpdateVariable>\n_.set('x', 1);\n</UpdateVariable>";
const CAPTURED_MESSAGES: SillyTavern.SendingMessage[] = [
    { role: 'system', content: 'captured system' },
    { role: 'user', content: 'captured user' },
];
const PREFLIGHT = Object.freeze({ marker: 'preflight' }) as unknown as PiRuntimePreflight;

const mockCaptureGeneratePrompt = jest.mocked(captureGeneratePrompt);
const mockCaptureGenerateRawPrompt = jest.mocked(captureGenerateRawPrompt);
const mockAssertPiRuntimeConfiguration = jest.mocked(assertPiRuntimeConfiguration);
const mockIsNonRetryablePiRuntimeError = jest.mocked(isNonRetryablePiRuntimeError);
const mockRunPiRequest = jest.mocked(runPiRequest);
const mockBeginPiRequestAttempt = jest.mocked(beginPiRequestAttempt);
const mockIsPiRequestAbortedError = jest.mocked(isPiRequestAbortedError);
const mockStopExtraModelRequestById = jest.mocked(stopExtraModelRequestById);

function captureResult(config: GenerateConfig): PromptCaptureResult {
    const generation_id = config.generation_id || 'capture-generated-id';
    return {
        generationId: generation_id,
        marker: `marker:${generation_id}`,
        markerMatched: true,
        captured: true,
        stopSucceeded: true,
        messages: structuredClone(CAPTURED_MESSAGES),
    };
}

function configurePiSource() {
    const store = useDataStore();
    Object.assign(store.settings.额外模型解析配置, {
        模型来源: '更多' as const,
        应答格式: '聊天消息' as const,
        请求方式: '依次请求，失败后重试' as const,
        请求次数: 3,
        破限方案: '使用内置破限' as const,
    });
    Object.assign(store.settings.额外模型解析配置.pi, {
        provider: 'openai',
        api: 'openai-responses',
        authType: 'api_key' as const,
        endpoint: 'https://api.openai.com/v1',
        model: 'gpt-5-mini',
        contextWindow: 128_000,
    });
    store.settings.额外模型解析配置.密钥 = 'test-key';
    store.settings.额外模型解析配置.最大回复token数 = 4096;
    store.settings.通知.额外模型解析中 = false;
    return store;
}

// Pi 策略编排：各提示词方案接入 Pi，同时保留旧来源路径和全局请求配置边界。
describe('invoke extra model through Pi', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (globalThis as any).SillyTavern.extensionSettings = {};
        (globalThis as any).SillyTavern.getChatCompletionModel = jest
            .fn()
            .mockReturnValue('st-model');
        (globalThis as any).generate = jest.fn().mockResolvedValue(VALID_UPDATE);
        (globalThis as any).generateRaw = jest.fn().mockResolvedValue(VALID_UPDATE);
        (globalThis as any).getPreset = jest.fn().mockReturnValue({ prompts: [] });
        (globalThis as any).getPresetNames = jest.fn().mockReturnValue(['pi-preset']);

        mockAssertPiRuntimeConfiguration.mockResolvedValue(PREFLIGHT);
        mockIsNonRetryablePiRuntimeError.mockReturnValue(false);
        mockRunPiRequest.mockResolvedValue(VALID_UPDATE);
        mockIsPiRequestAbortedError.mockReturnValue(false);
        mockStopExtraModelRequestById.mockReturnValue(true);
        const capture: typeof captureGeneratePrompt = async (config, options) => {
            const prompt = captureResult(config);
            return { ...prompt, result: await options?.onCaptured(prompt) };
        };
        mockCaptureGeneratePrompt.mockImplementation(capture);
        mockCaptureGenerateRawPrompt.mockImplementation(capture);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        delete (globalThis as any).generate;
        delete (globalThis as any).generateRaw;
        delete (globalThis as any).getPreset;
        delete (globalThis as any).getPresetNames;
        delete (globalThis as any).SillyTavern.getChatCompletionModel;
    });

    // 请求快照与批次锁：面板编辑不改变重试配置，并发未结束时保持批次占用。
    test('keeps retries bound to the original Pi configuration after panel edits', async () => {
        const store = configurePiSource();
        store.versions.tavernhelper = '4.9.3';
        const settings = store.settings.额外模型解析配置;
        settings.请求次数 = 2;
        settings.max_chat_history = 12;
        mockRunPiRequest.mockImplementationOnce(async () => {
            // Editing the next request must not change this batch's capture/response contract.
            settings.模型来源 = '自定义';
            settings.应答格式 = '格式化输出';
            settings.破限方案 = '使用当前预设';
            settings.max_chat_history = 30;
            settings.pi.model = 'gemini-other';
            throw new Error('transient provider failure');
        });
        jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(invokeExtraModelWithStrategy()).resolves.toBe(VALID_UPDATE);

        expect(mockAssertPiRuntimeConfiguration).toHaveBeenCalledTimes(1);
        expect(mockAssertPiRuntimeConfiguration.mock.calls[0][0].settings).toMatchObject({
            模型来源: '更多',
            应答格式: '聊天消息',
            max_chat_history: 12,
            pi: { model: 'gpt-5-mini' },
        });
        expect(mockCaptureGeneratePrompt).not.toHaveBeenCalled();
        expect(mockCaptureGenerateRawPrompt).toHaveBeenCalledTimes(2);
        expect(mockBeginPiRequestAttempt).toHaveBeenCalledTimes(2);
        for (const [config] of mockCaptureGenerateRawPrompt.mock.calls) {
            expect(config.max_chat_history).toBe(12);
            expect(config.generation_id).toEqual(expect.any(String));
            expect(JSON.stringify(config)).not.toContain('formatted-output mode');
        }
        expect(mockRunPiRequest).toHaveBeenCalledTimes(2);
        expect((globalThis as any).generate).not.toHaveBeenCalled();
        expect((globalThis as any).generateRaw).not.toHaveBeenCalled();
    });

    test('holds the batch lock while concurrent requests are still pending', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求方式 = '同时请求多次';
        store.settings.额外模型解析配置.请求次数 = 2;
        let finish!: (result: string) => void;
        let started!: () => void;
        const ready = new Promise<void>(resolve => {
            started = resolve;
        });
        const response = new Promise<string>(resolve => {
            finish = resolve;
        });
        mockRunPiRequest.mockImplementation(() => {
            started();
            return response;
        });
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const first = invokeExtraModelWithStrategy();
        await ready;

        try {
            await expect(invokeExtraModelWithStrategy()).resolves.toBeNull();
            expect(mockAssertPiRuntimeConfiguration).toHaveBeenCalledTimes(1);
            expect(store.runtimes.is_during_extra_analysis).toBe(true);
        } finally {
            finish(VALID_UPDATE);
            await first;
        }
        expect(store.runtimes.is_during_extra_analysis).toBe(false);
    });

    // 提示词路由：内置破限、当前预设、其他预设分别走正确捕获入口，旧来源不进入 Pi。
    test.each([
        ['使用当前预设', 'generate'],
        ['使用其他预设', 'generateRaw'],
        ['使用内置破限', 'generateRaw'],
        ['内置破限【新】', 'generateRaw'],
    ] as const)(
        'routes %s prompt construction through Pi after %s capture',
        async (route, runner) => {
            const store = configurePiSource();
            store.settings.额外模型解析配置.破限方案 = route;
            store.settings.额外模型解析配置.其他预设名称 = 'pi-preset';

            await expect(generateExtraModel()).resolves.toBe(VALID_UPDATE);

            const expected_capture =
                runner === 'generate' ? mockCaptureGeneratePrompt : mockCaptureGenerateRawPrompt;
            const unexpected_capture =
                runner === 'generate' ? mockCaptureGenerateRawPrompt : mockCaptureGeneratePrompt;
            expect(expected_capture).toHaveBeenCalledTimes(1);
            expect(unexpected_capture).not.toHaveBeenCalled();
            expect((globalThis as any).generate).not.toHaveBeenCalled();
            expect((globalThis as any).generateRaw).not.toHaveBeenCalled();
            expect(mockRunPiRequest).toHaveBeenCalledTimes(1);
            expect(mockBeginPiRequestAttempt).toHaveBeenCalledWith(
                mockRunPiRequest.mock.calls[0][0].generationId
            );
            expect(mockBeginPiRequestAttempt.mock.results[0].value.release).toHaveBeenCalledTimes(
                1
            );
            expect(mockRunPiRequest).toHaveBeenCalledWith(
                expect.objectContaining({
                    preflight: PREFLIGHT,
                    messages: CAPTURED_MESSAGES,
                    generationId: expect.any(String),
                })
            );

            const capture_config = expected_capture.mock.calls[0][0];
            expect(JSON.stringify(capture_config).includes('回忆我们的约定')).toBe(
                route === '内置破限【新】'
            );
            const runtime_input = mockRunPiRequest.mock.calls[0][0];
            expect(runtime_input.generationId).toBe(
                capture_config.generation_id || 'capture-generated-id'
            );
        }
    );

    test.each(['使用当前预设', '使用其他预设', '使用内置破限', '内置破限【新】'] as const)(
        'preserves incremental repair prompts through Pi with %s',
        async route => {
            const store = configurePiSource();
            store.settings.额外模型解析配置.破限方案 = route;
            store.settings.额外模型解析配置.其他预设名称 = 'pi-preset';

            await expect(
                generateExtraModel({
                    incremental_repair_snapshot: { hp: 70 },
                    task: 'INCREMENTAL_REPAIR_TASK',
                    task_suffix: 'INCREMENTAL_REPAIR_CONSTRAINTS',
                    user_input: 'INCREMENTAL_REPAIR_INPUT',
                })
            ).resolves.toBe(VALID_UPDATE);

            const capture =
                route === '使用当前预设' ? mockCaptureGeneratePrompt : mockCaptureGenerateRawPrompt;
            expect(capture).toHaveBeenCalledTimes(1);
            const config = capture.mock.calls[0][0];
            expect(config.user_input).toBe('INCREMENTAL_REPAIR_INPUT');
            expect(JSON.stringify(config)).toContain(
                'INCREMENTAL_REPAIR_TASK\\nINCREMENTAL_REPAIR_CONSTRAINTS'
            );
            expect(mockRunPiRequest).toHaveBeenCalledWith(
                expect.objectContaining({
                    generationId: config.generation_id,
                    preflight: PREFLIGHT,
                })
            );
            expect((globalThis as any).generate).not.toHaveBeenCalled();
            expect((globalThis as any).generateRaw).not.toHaveBeenCalled();
        }
    );

    test.each([
        '依次请求，失败后重试',
        '同时请求多次',
        '先请求一次, 失败后再同时请求多次',
    ] as const)(
        'awaits incremental repair validation before accepting a Pi result with %s',
        async strategy => {
            const store = configurePiSource();
            store.settings.额外模型解析配置.请求方式 = strategy;
            store.settings.额外模型解析配置.请求次数 = 2;
            const valid_patch =
                '<UpdateVariable><JSONPatch>[{"op":"replace","path":"/hp","value":72}]</JSONPatch></UpdateVariable>';
            mockRunPiRequest
                .mockResolvedValueOnce('<UpdateVariable><JSONPatch>[]</JSONPatch></UpdateVariable>')
                .mockResolvedValueOnce(valid_patch);
            const validate_result = jest.fn(async (result: string) => {
                await Promise.resolve();
                if (result.includes('[]'))
                    throw new Error('repair did not correct the missing value');
                return `<!-- validated -->${result}`;
            });
            jest.spyOn(console, 'error').mockImplementation(() => {});

            await expect(
                invokeExtraModelWithStrategy({ task: 'INCREMENTAL_REPAIR_TASK', validate_result })
            ).resolves.toBe(`<!-- validated -->${valid_patch}`);

            expect(mockRunPiRequest).toHaveBeenCalledTimes(2);
            expect(validate_result).toHaveBeenCalledTimes(2);
            expect(mockCaptureGenerateRawPrompt).toHaveBeenCalledTimes(2);
            for (const [config] of mockCaptureGenerateRawPrompt.mock.calls) {
                expect(JSON.stringify(config)).toContain('INCREMENTAL_REPAIR_TASK');
            }
            expect(store.runtimes.is_during_extra_analysis).toBe(false);
        }
    );

    test('keeps the normal D0 task and lastUserMessage in sync with overrides and suffixes', async () => {
        const settings = configurePiSource().settings.额外模型解析配置;
        settings.破限方案 = '内置破限【新】';
        await generateExtraModel({ task_suffix: 'SUFFIX' });
        await generateExtraModel({ task: 'OVERRIDE', task_suffix: 'SUFFIX' });
        const tasks = [variable_update_task + '\nSUFFIX', 'OVERRIDE\nSUFFIX'];
        const macros = jest
            .mocked(SillyTavern.registerMacro)
            .mock.calls.filter(([name]) => name === 'lastUserMessage');
        for (const [index, expected] of tasks.entries()) {
            const config = mockCaptureGenerateRawPrompt.mock.calls[index][0];
            expect(config.injects?.filter(prompt => prompt.depth === 0)).toEqual([
                expect.objectContaining({ role: 'system', content: expected }),
            ]);
            const value = macros[index][1];
            expect(typeof value === 'function' ? value('test') : value).toBe(expected);
        }
    });

    test('isolates post-update repair instructions from the normal variable preset', async () => {
        const settings = configurePiSource().settings.额外模型解析配置;
        settings.破限方案 = '内置破限【新】';
        const task = buildVariablePresetRepairTask([{ path: '/hp', before: 100, after: 70 }]);
        const user_input = buildIncrementalRepairPromptTail('核对体力');
        await generateExtraModel();
        await generateExtraModel({ incremental_repair_snapshot: { hp: 70 }, task, user_input });
        await generateExtraModel();

        const [[normal], [repair], [next]] = mockCaptureGenerateRawPrompt.mock.calls;
        expect(normal.injects?.[0]).toMatchObject({ depth: 0, content: variable_update_task });
        expect(normal.user_input).toBe('遵循<must>指令');
        expect(next.injects).toEqual(normal.injects);
        expect(JSON.stringify(repair)).not.toContain('回忆我们的约定');
        expect(repair.user_input).toBe(user_input);
        expect(repair.user_input).toContain('<user_focus>核对体力</user_focus>');
        expect(JSON.stringify(repair).split('核对体力')).toHaveLength(2);
        expect(repair.injects).toMatchObject([
            { depth: 0, content: task },
            { depth: 2, content: '<past_observe>' },
            { depth: 1, content: '</past_observe>' },
        ]);
        const prompts = repair.ordered_prompts!;
        const original = normal.ordered_prompts!;
        expect(prompts).toHaveLength(original.length);
        expect(prompts.map(p => (typeof p === 'string' ? p : p.role))).toEqual(
            original.map(p => (typeof p === 'string' ? p : p.role))
        );
        expect(prompts.slice(3, 12)).toEqual(original.slice(3, 12));
        expect(prompts[1]).toEqual(original[1]);
        expect(JSON.stringify(repair)).not.toContain('结算前的变量快照');
        expect(JSON.stringify(prompts)).not.toContain('按要求写分析');
        expect(prompts[0]).toMatchObject({ content: expect.stringContaining('本轮更新执行后') });
        expect(prompts[0]).toMatchObject({ content: expect.stringContaining('user_focus') });
        expect(prompts[2]).toMatchObject({ content: expect.stringContaining('用户未补充方向') });
        expect(prompts[2]).toMatchObject({ content: expect.stringContaining('目标值减去当前值') });
        expect(prompts.at(-1)).toMatchObject({
            content: expect.stringContaining('user_focus'),
        });
        expect(JSON.stringify(prompts.at(-1))).toContain(
            '<UpdateVariable><JSONPatch>[]</JSONPatch></UpdateVariable>'
        );
        expect(next.ordered_prompts).toEqual(original);
        expect(JSON.stringify(original)).toContain('结算前的变量快照');
    });

    test.each([
        ['4.9.1', '与插头相同'],
        ['4.13.2', '自定义'],
    ] as const)(
        'delivers the focus and snapshot through TavernHelper %s (%s)',
        async (version, source) => {
            const store = useDataStore();
            store.versions.tavernhelper = version;
            Object.assign(store.settings.额外模型解析配置, {
                模型来源: source,
                破限方案: '内置破限【新】',
                应答格式: '聊天消息',
            });
            const focus = buildIncrementalRepairPromptTail('核对止血散');
            const snapshot = { hp: 70, 药袋: { 止血散: 3 } };
            const sent: SillyTavern.SendingMessage[] = [];
            (globalThis as any).generateRaw.mockImplementation(
                async (config: GenerateRawConfig) => {
                    sent.push(
                        { role: 'user', content: config.user_input },
                        { ...(config.ordered_prompts!.at(-1) as RolePrompt) }
                    );
                    await (globalThis as any).eventEmit(
                        tavern_events.CHAT_COMPLETION_SETTINGS_READY,
                        { messages: sent }
                    );
                    return version === '4.9.1'
                        ? VALID_UPDATE
                        : { content: VALID_UPDATE, reasoning: "_.set('x', 999);" };
                }
            );
            await expect(
                generateExtraModel({
                    user_input: focus,
                    task: buildVariablePresetRepairTask([]),
                    incremental_repair_snapshot: snapshot,
                })
            ).resolves.toBe(VALID_UPDATE);
            expect(sent[0].content).toBe(focus);
            expect(sent[1].content).toContain(JSON.stringify(snapshot));
            expect(sent[1].content).not.toContain('__MVU_REPAIR_');
            expect(sent[1].content).toContain('<mvu_delivery>');
        }
    );

    test('releases the snapshot listener even when the helper fails before dispatch', async () => {
        const store = useDataStore();
        store.versions.tavernhelper = '4.9.1';
        Object.assign(store.settings.额外模型解析配置, {
            模型来源: '自定义',
            破限方案: '内置破限【新】',
            应答格式: '聊天消息',
        });
        (globalThis as any).generateRaw.mockRejectedValueOnce(new Error('assembly failed'));
        await expect(
            generateExtraModel({ incremental_repair_snapshot: { hp: 70 } })
        ).rejects.toThrow('assembly failed');
        const config = jest.mocked(generateRaw).mock.calls[0][0];
        const delivery = config.ordered_prompts!.at(-1) as RolePrompt;
        const copy = { ...delivery };
        await (globalThis as any).eventEmit(tavern_events.CHAT_COMPLETION_SETTINGS_READY, {
            messages: [copy],
        });
        expect(copy).toEqual(delivery);
    });

    test.each(['依次请求，失败后重试', '同时请求多次'] as const)(
        'preserves the final async validation error after %s attempts fail',
        async strategy => {
            const store = configurePiSource();
            store.settings.额外模型解析配置.请求方式 = strategy;
            store.settings.额外模型解析配置.请求次数 = 2;
            const error = new Error('trial update failed');
            const validate_result = jest.fn(async () => {
                await Promise.resolve();
                throw error;
            });
            jest.spyOn(console, 'error').mockImplementation(() => {});

            await expect(invokeExtraModelWithStrategy({ validate_result })).rejects.toBe(error);
            expect(validate_result).toHaveBeenCalledTimes(2);
            expect(store.runtimes.is_during_extra_analysis).toBe(false);
        }
    );

    test.each(['与插头相同', '自定义'] as const)(
        'keeps the %s source on the existing TavernHelper path',
        async source => {
            const store = useDataStore();
            store.versions.tavernhelper = '4.8.13';
            store.settings.额外模型解析配置.模型来源 = source;
            store.settings.额外模型解析配置.破限方案 = '使用内置破限';

            await expect(generateExtraModel()).resolves.toBe(VALID_UPDATE);

            expect((globalThis as any).generateRaw).toHaveBeenCalledTimes(1);
            expect(mockAssertPiRuntimeConfiguration).not.toHaveBeenCalled();
            expect(mockCaptureGeneratePrompt).not.toHaveBeenCalled();
            expect(mockCaptureGenerateRawPrompt).not.toHaveBeenCalled();
            expect(mockRunPiRequest).not.toHaveBeenCalled();
        }
    );

    test('assembles the built-in variable preset without looking up a saved preset', async () => {
        const settings = useDataStore().settings.额外模型解析配置;
        settings.模型来源 = '与插头相同';
        settings.破限方案 = '内置破限【新】';
        settings.应答格式 = '聊天消息';
        settings.随机头部 = true;
        jest.mocked(SillyTavern.getChatCompletionModel).mockReturnValue('gemini-test');

        await expect(generateExtraModel({ task: 'UPDATE_TASK' })).resolves.toBe(VALID_UPDATE);
        expect(getPreset).not.toHaveBeenCalled();
        const config = jest.mocked(generateRaw).mock.calls[0][0];
        expect(config.ordered_prompts).toEqual([
            { role: 'system', content: expect.stringContaining('你是析') },
            { role: 'system', content: expect.stringContaining('<mvu_persona>') },
            { role: 'system', content: expect.stringContaining('<mvu_settlement>') },
            'world_info_before',
            'persona_description',
            'char_description',
            'char_personality',
            'scenario',
            'world_info_after',
            { role: 'user', content: expect.any(String) },
            { role: 'assistant', content: expect.any(String) },
            'chat_history',
            { role: 'user', content: expect.any(String) },
            { role: 'assistant', content: expect.any(String) },
            { role: 'user', content: expect.any(String) },
            { role: 'system', content: expect.stringContaining('<mvu_delivery>') },
        ]);
        expect(config.injects).toMatchObject([
            { depth: 0, content: 'UPDATE_TASK' },
            { depth: 2, content: '<past_observe>' },
            { depth: 1, content: '</past_observe>' },
        ]);
    });

    test.each(['工具调用', '格式化输出', '格式化输出(v4兼容)'] as const)(
        'uses original built-in prompts for %s and restores the chat preset when switching back',
        async format => {
            const settings = configurePiSource().settings.额外模型解析配置;
            settings.应答格式 = format;
            if (format !== '工具调用') {
                mockRunPiRequest.mockResolvedValue(
                    JSON.stringify({
                        analysis: 'ok',
                        json_patch: [{ op: 'replace', path: '/x', value: 1 }],
                    })
                );
            }
            await generateExtraModel();
            settings.破限方案 = '内置破限【新】';
            await generateExtraModel();
            const [[original], [fallback]] = mockCaptureGenerateRawPrompt.mock.calls;
            expect(fallback.ordered_prompts).toEqual(original.ordered_prompts);
            expect(fallback.injects).toEqual(original.injects);
            expect(settings.破限方案).toBe('内置破限【新】');

            settings.应答格式 = '聊天消息';
            mockRunPiRequest.mockResolvedValue(VALID_UPDATE);
            await generateExtraModel();
            expect(mockCaptureGenerateRawPrompt.mock.calls[2][0].ordered_prompts).toContainEqual({
                role: 'system',
                content: expect.stringContaining('<mvu_delivery>'),
            });
        }
    );

    test('keeps the legacy diagnostic response body for a malformed non-Pi result', async () => {
        const store = useDataStore();
        store.versions.tavernhelper = '4.8.13';
        store.settings.额外模型解析配置.模型来源 = '自定义';
        store.settings.额外模型解析配置.破限方案 = '使用内置破限';
        const legacy_response = 'legacy malformed response diagnostic';
        (globalThis as any).generateRaw.mockResolvedValue(legacy_response);
        const previous_yaml = (globalThis as any).YAML;
        (globalThis as any).YAML = YAML;

        try {
            await expect(generateExtraModel()).rejects.toThrow(legacy_response);
        } finally {
            if (previous_yaml === undefined) {
                delete (globalThis as any).YAML;
            } else {
                (globalThis as any).YAML = previous_yaml;
            }
        }

        expect(mockAssertPiRuntimeConfiguration).not.toHaveBeenCalled();
        expect(mockRunPiRequest).not.toHaveBeenCalled();
    });

    // 预检和失败传播：静态错误只检查一次，重试使用独立编号，服务商错误先脱敏。
    test('runs static Pi preflight once before retries and propagates its failure', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求次数 = 4;
        const error = new Error('unsupported Pi configuration');
        mockAssertPiRuntimeConfiguration.mockRejectedValueOnce(error);

        await expect(invokeExtraModelWithStrategy()).rejects.toBe(error);

        expect(mockAssertPiRuntimeConfiguration).toHaveBeenCalledTimes(1);
        expect(mockCaptureGeneratePrompt).not.toHaveBeenCalled();
        expect(mockCaptureGenerateRawPrompt).not.toHaveBeenCalled();
        expect(mockRunPiRequest).not.toHaveBeenCalled();
    });

    test('assigns a distinct generation id to every serial Pi attempt', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求次数 = 2;
        const first_error = new Error('retryable provider failure');
        mockRunPiRequest.mockRejectedValueOnce(first_error).mockResolvedValueOnce(VALID_UPDATE);
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(invokeExtraModelWithStrategy()).resolves.toBe(VALID_UPDATE);

        expect(mockAssertPiRuntimeConfiguration).toHaveBeenCalledTimes(1);
        expect(mockCaptureGenerateRawPrompt).toHaveBeenCalledTimes(2);
        expect(mockRunPiRequest).toHaveBeenCalledTimes(2);
        const capture_ids = mockCaptureGenerateRawPrompt.mock.calls.map(
            ([config]) => config.generation_id
        );
        const runtime_ids = mockRunPiRequest.mock.calls.map(([input]) => input.generationId);
        expect(capture_ids).toEqual([expect.any(String), expect.any(String)]);
        expect(new Set(capture_ids).size).toBe(2);
        expect(runtime_ids).toEqual(capture_ids);

        console_error.mockRestore();
    });

    test('sanitizes a Pi provider error before logging and retrying it', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求次数 = 2;
        const original_locale = i18n.global.locale.value;
        i18n.global.locale.value = 'en';
        const provider_error = Object.assign(
            new Error('upstream response echoed Authorization: Bearer integration-secret'),
            {
                name: 'PiRuntimeError',
                code: 'provider',
                retryable: true,
            }
        );
        mockRunPiRequest.mockRejectedValueOnce(provider_error).mockResolvedValueOnce(VALID_UPDATE);
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        try {
            await expect(invokeExtraModelWithStrategy()).resolves.toBe(VALID_UPDATE);

            expect(mockRunPiRequest).toHaveBeenCalledTimes(2);
            expect(console_error).toHaveBeenCalledWith(provider_error);
            expect(provider_error.message).toBe(
                'The provider request under More failed. Check the provider settings, credentials, and network, then retry.'
            );
            expect(`${provider_error.message}\n${provider_error.stack}`).not.toContain(
                'integration-secret'
            );
        } finally {
            i18n.global.locale.value = original_locale;
            console_error.mockRestore();
        }
    });

    test('propagates the last sanitized Pi provider error after all retries fail', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求次数 = 2;
        const first_error = Object.assign(new Error('first provider failure'), {
            name: 'PiRuntimeError',
            code: 'provider',
            retryable: true,
        });
        const last_error = Object.assign(
            new Error('last failure echoed Authorization: Bearer final-secret'),
            {
                name: 'PiRuntimeError',
                code: 'provider',
                retryable: true,
            }
        );
        mockRunPiRequest.mockRejectedValueOnce(first_error).mockRejectedValueOnce(last_error);
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(invokeExtraModelWithStrategy()).rejects.toBe(last_error);

        expect(mockRunPiRequest).toHaveBeenCalledTimes(2);
        expect(last_error.message).toBe(i18n.global.t('runtime.pi.requestFailed'));
        expect(`${last_error.message}\n${last_error.stack}`).not.toContain('final-secret');
        console_error.mockRestore();
    });

    test('propagates a sanitized Pi provider error after all concurrent attempts fail', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求方式 = '同时请求多次';
        store.settings.额外模型解析配置.请求次数 = 2;
        const provider_error = Object.assign(new Error('provider rejected request'), {
            name: 'PiRuntimeError',
            code: 'provider',
            retryable: true,
        });
        mockRunPiRequest.mockRejectedValue(provider_error);
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(invokeExtraModelWithStrategy()).rejects.toBe(provider_error);

        expect(mockRunPiRequest).toHaveBeenCalledTimes(2);
        expect(provider_error.message).toBe(i18n.global.t('runtime.pi.requestFailed'));
        console_error.mockRestore();
    });

    // 并发终止：取消、无效更新块或胜出结果都会按策略停止其他请求。
    test('treats a mixed concurrent failure as cancellation when one attempt was aborted', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求方式 = '同时请求多次';
        store.settings.额外模型解析配置.请求次数 = 2;
        const provider_error = Object.assign(new Error('provider rejected request'), {
            name: 'PiRuntimeError',
            code: 'provider',
            retryable: true,
        });
        const abort_error = new Error('Pi request aborted');
        mockRunPiRequest.mockRejectedValueOnce(provider_error).mockRejectedValueOnce(abort_error);
        mockIsPiRequestAbortedError.mockImplementation(error => error === abort_error);
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(invokeExtraModelWithStrategy()).resolves.toBeNull();

        expect(mockRunPiRequest).toHaveBeenCalledTimes(2);
        console_error.mockRestore();
    });

    test.each([
        ['missing update tag', 'provider echoed Authorization: Bearer sk-live-missing-tag-token'],
        [
            'invalid update command',
            '<UpdateVariable>refresh_token=sk-live-invalid-command-token</UpdateVariable>',
        ],
    ])('reports a protocol error while logging a Pi response with %s', async (_case, response) => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求次数 = 1;
        mockRunPiRequest.mockResolvedValue(response);
        mockIsNonRetryablePiRuntimeError.mockImplementation(
            error =>
                error instanceof Error &&
                error.name === 'PiRuntimeError' &&
                (error as Error & { code?: unknown }).code === 'protocol'
        );
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        const error = await invokeExtraModelWithStrategy().catch(cause => cause);

        expect(error).toMatchObject({
            name: 'PiRuntimeError',
            code: 'protocol',
            retryable: false,
        });
        expect(error.message).toBe(i18n.global.t('runtime.pi.protocolError'));
        expect(mockRunPiRequest).toHaveBeenCalledTimes(1);
        expect(console_error).toHaveBeenCalledWith(expect.stringContaining('sk-live'));
        expect(console_error).toHaveBeenLastCalledWith(error);

        const observable_error_text = [
            String(error),
            error instanceof Error ? error.stack : '',
        ].join('\n');
        expect(observable_error_text).not.toContain(response);
        expect(observable_error_text).not.toContain('Bearer');
        expect(observable_error_text).not.toContain('sk-live');
        expect(observable_error_text).not.toContain('refresh_token');

        console_error.mockRestore();
    });

    test('stops every concurrent Pi generation after a winner resolves', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求方式 = '同时请求多次';
        store.settings.额外模型解析配置.请求次数 = 3;
        type PiResult = Awaited<ReturnType<typeof runPiRequest>>;
        const requests = new Map<
            string,
            {
                resolve: (value: PiResult) => void;
                reject: (reason?: unknown) => void;
            }
        >();
        mockRunPiRequest.mockImplementation(
            input =>
                new Promise<PiResult>((resolve, reject) => {
                    requests.set(input.generationId, { resolve, reject });
                    if (requests.size === 3) {
                        requests.values().next().value!.resolve(VALID_UPDATE);
                    }
                })
        );
        mockStopExtraModelRequestById.mockImplementation(generation_id => {
            requests.get(generation_id)?.reject(new Error(`stopped:${generation_id}`));
            return true;
        });
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(invokeExtraModelWithStrategy()).resolves.toBe(VALID_UPDATE);

        expect(mockCaptureGenerateRawPrompt).toHaveBeenCalledTimes(3);
        expect(mockRunPiRequest).toHaveBeenCalledTimes(3);
        const runtime_ids = mockRunPiRequest.mock.calls.map(([input]) => input.generationId);
        expect(new Set(runtime_ids).size).toBe(3);
        expect(mockStopExtraModelRequestById.mock.calls).toEqual(
            runtime_ids.map(generation_id => [generation_id])
        );
        expect(console_error).toHaveBeenCalledTimes(2);
    });

    // 不可重试边界：配置、协议和主动停止错误不继续尝试，也不修改酒馆全局请求体。
    test('propagates a non-retryable Pi runtime error without another attempt', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求次数 = 4;
        const deterministic_error = new Error('captured prompt exceeds Pi context window');
        mockRunPiRequest.mockRejectedValue(deterministic_error);
        mockIsNonRetryablePiRuntimeError.mockImplementation(error => error === deterministic_error);
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(invokeExtraModelWithStrategy()).rejects.toBe(deterministic_error);

        expect(mockAssertPiRuntimeConfiguration).toHaveBeenCalledTimes(1);
        expect(mockCaptureGenerateRawPrompt).toHaveBeenCalledTimes(1);
        expect(mockRunPiRequest).toHaveBeenCalledTimes(1);
        expect(console_error).toHaveBeenCalledTimes(1);
    });

    test('does not retry a manually aborted Pi request', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.请求次数 = 4;
        const abort_error = new Error('Pi request aborted');
        mockRunPiRequest.mockRejectedValue(abort_error);
        mockIsPiRequestAbortedError.mockImplementation(error => error === abort_error);
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(invokeExtraModelWithStrategy()).resolves.toBeNull();

        expect(mockAssertPiRuntimeConfiguration).toHaveBeenCalledTimes(1);
        expect(mockCaptureGenerateRawPrompt).toHaveBeenCalledTimes(1);
        expect(mockRunPiRequest).toHaveBeenCalledTimes(1);

        console_error.mockRestore();
    });

    test('fails closed when Pi structured output cannot be parsed', async () => {
        const store = configurePiSource();
        store.settings.额外模型解析配置.应答格式 = '格式化输出';
        // This would be accepted by the legacy fallback, so rejection proves the Pi path is strict.
        mockRunPiRequest.mockResolvedValue(VALID_UPDATE);
        const console_error = jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(generateExtraModel()).rejects.toThrow();

        expect(mockCaptureGenerateRawPrompt).toHaveBeenCalledTimes(1);
        expect(mockRunPiRequest).toHaveBeenCalledTimes(1);
        expect(console_error).toHaveBeenCalled();
    });

    test('does not modify the global ST custom body for More source', async () => {
        const store = configurePiSource();
        store.versions.tavernhelper = '4.8.12';
        store.settings.额外模型解析配置.应答格式 = '格式化输出(v4兼容)';
        (globalThis as any).SillyTavern.chatCompletionSettings.custom_include_body =
            'sentinel: true';
        mockRunPiRequest.mockResolvedValue(
            JSON.stringify({
                analysis: 'ok',
                json_patch: [{ op: 'replace', path: '/x', value: 1 }],
            })
        );

        await expect(generateExtraModel()).resolves.toContain('<JSONPatch>');

        expect((globalThis as any).SillyTavern.chatCompletionSettings.custom_include_body).toBe(
            'sentinel: true'
        );
        expect((globalThis as any).builtin.saveSettings).not.toHaveBeenCalled();
        expect((globalThis as any).generate).not.toHaveBeenCalled();
        expect((globalThis as any).generateRaw).not.toHaveBeenCalled();
    });
});
