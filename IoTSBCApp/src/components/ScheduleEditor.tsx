import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
    View,
    Text,
    StyleSheet,
    ScrollView,
    TouchableOpacity,
    Alert,
} from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Preset, Schedule } from '../types';
import { DAY_NAMES, formatTime } from '../services/scheduleEngine';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';
import { useThemeColors } from '../hooks/useTheme';
import Header from './Header';
import WheelPicker, { ITEM_HEIGHT } from './WheelPicker';

interface ScheduleEditorProps {
    /** 편집할 스케줄 (없으면 새로 추가) */
    schedule: Schedule | null;
    presets: Preset[];
    onSave: (schedule: Omit<Schedule, 'id'> & { id?: string }) => void;
    onCancel: () => void;
}

const DAY_PRESETS: { label: string; days: number[] }[] = [
    { label: '매일', days: [0, 1, 2, 3, 4, 5, 6] },
    { label: '평일', days: [1, 2, 3, 4, 5] },
    { label: '주말', days: [0, 6] },
];

const HOUR_DATA = Array.from({ length: 12 }, (_, i) => String(i + 1));
const MINUTE_DATA = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));
const MERIDIEM_DATA = ['오전', '오후'];

const mod = (n: number, m: number) => ((n % m) + m) % m;

const sameDays = (a: number[], b: number[]) => {
    if (a.length !== b.length) return false;
    const sortedA = [...a].sort((x, y) => x - y);
    const sortedB = [...b].sort((x, y) => x - y);
    return sortedA.every((v, i) => v === sortedB[i]);
};

/** 24시간(hour) → 12시간 표기용 인덱스들 */
const to12 = (hour24: number) => {
    const meridiemIndex = hour24 < 12 ? 0 : 1;
    const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
    return { meridiemIndex, hourIndex: hour12 - 1 };
};

/** 12시간 표기 → 24시간(hour) */
const to24 = (meridiemIndex: number, hourIndex: number) => {
    const hour12 = hourIndex + 1; // 1~12
    if (meridiemIndex === 0) return hour12 === 12 ? 0 : hour12;
    return hour12 === 12 ? 12 : hour12 + 12;
};

export default function ScheduleEditor({
    schedule,
    presets,
    onSave,
    onCancel,
}: ScheduleEditorProps) {
    const insets = useSafeAreaInsets();
    const isNew = schedule === null;

    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);

    const initial = useMemo(() => {
        const [h, m] = (schedule?.time ?? '07:00').split(':').map(Number);
        return { hour: Number.isFinite(h) ? h : 7, minute: Number.isFinite(m) ? m : 0 };
    }, [schedule]);

    const [hour, setHour] = useState(initial.hour);
    const [minute, setMinute] = useState(initial.minute);
    const [days, setDays] = useState<number[]>(schedule?.days ?? []);
    const [presetId, setPresetId] = useState<number>(schedule?.presetId ?? presets[0]?.id ?? 1);

    const time = useMemo(() => formatTime(hour, minute), [hour, minute]);
    const { meridiemIndex, hourIndex } = to12(hour);

    // 세 핸들러 모두 setState의 함수형 업데이트만 사용해 외부 의존성이 없으므로
    // useCallback([])으로 참조를 고정한다. 그래야 WheelPicker(React.memo)가, 예를
    // 들어 분침을 돌릴 때 시침/오전오후 휠까지 같이 리렌더되는 걸 막을 수 있다 —
    // 안 그러면 던질 때마다 관련 없는 휠들까지 매번 다시 그려져 프레임이 끊긴다.
    const handleMeridiemChange = useCallback(
        (index: number) => setHour((h) => to24(index, to12(h).hourIndex)),
        [],
    );

    /**
     * 실제 시계에서 오전/오후는 "11"(index 10) → "12"(index 11) 경계에서 바뀐다
     * (12시 정오/자정 자체가 그 경계).
     *
     * 처음엔 "이전 hourIndex가 10이고 새 index가 11이면(그 반대도)" 식으로 경계를
     * 직접 비교해서 감지했는데, 빠르게 스크롤하면 onScroll이 16ms에 한 번만 오기
     * 때문에 그 사이 인덱스가 한 번에 여러 칸(예: 9 → 1, 즉 10과 11을 건너뛰고)
     * 넘어가버려서 정확히 "10→11"인 순간 자체를 놓쳐버렸다 — 아이폰/갤럭시 알람
     * 앱은 빠르게 스크롤해도 오전/오후가 잘 바뀌는데 이 앱만 안 바뀌던 이유.
     *
     * WheelPicker가 매번 넘겨주는 rawIndex(휠이 감기지 않은 절대 위치)의 "직전 대비
     * 변화량(delta)"을 24시간 값에 그대로 더하는 방식으로 바꿨다. 한 번에 몇 칸을
     * 건너뛰었든, 심지어 한 바퀴(12칸) 넘게 건너뛰었어도 delta는 항상 정확해서
     * 경계를 놓치는 경우 자체가 없다.
     */
    const hourRawRef = useRef<number | null>(null);
    const handleHourChange = useCallback((_index: number, raw: number) => {
        if (hourRawRef.current === null) {
            hourRawRef.current = raw;
            return;
        }
        const delta = raw - hourRawRef.current;
        hourRawRef.current = raw;
        if (delta === 0) return;
        setHour((h) => mod(h + delta, 24));
    }, []);

    const handleMinuteChange = useCallback((index: number) => setMinute(index), []);

    const toggleDay = (day: number) => {
        setDays((prev) =>
            prev.includes(day)
                ? prev.filter((d) => d !== day)
                : [...prev, day].sort((a, b) => a - b),
        );
    };

    const handleSave = () => {
        if (!presets.some((p) => p.id === presetId)) {
            Alert.alert('프리셋을 선택하세요', '실행할 프리셋을 선택해야 합니다.');
            return;
        }

        // 요일을 하나도 안 고르면(휴대폰 알람 앱처럼) "1회성"으로 저장한다 --
        // days가 빈 배열이면 다음 예정 시각 딱 한 번만 실행되고 자동으로 꺼진다.
        onSave({
            id: schedule?.id,
            name: time + (days.length === 0 ? ' 알람' : ' 스케줄'),
            enabled: schedule?.enabled ?? true,
            time,
            days: [...days].sort((a, b) => a - b),
            presetId,
        });
    };

    return (
        <View style={styles.container}>
            <Header
                title={isNew ? '스케줄 추가' : '스케줄 편집'}
                showBack
                onBackPress={onCancel}
            />

            {/*
              ── 시간 (드래그 휠) ──
              WheelPicker 내부는 (끝없이 스크롤되도록) 가상화 리스트(FlatList)를 쓰는데,
              같은 방향(세로)으로 스크롤되는 일반 ScrollView 안에 중첩되면 RN이
              "VirtualizedLists should never be nested inside plain ScrollViews with the
              same orientation" 에러를 낸다 — 가상화(화면 밖 항목은 실제로 안 그리는 것)가
              깨질 수 있어서다. 그래서 아래 ScrollView 밖, Header 바로 아래에 고정된
              섹션으로 뺐다.

              예전에는 휠을 돌리는 동안 아래 ScrollView를 setNativeProps로 잠그고(카운터)
              다 멈추면 푸는 코드가 있었다(중첩돼 있던 시절 휠 드래그를 상위가 가로채는 걸
              막으려던 것). 중첩이 아니게 된 뒤로는 필요 없을 뿐 아니라, 안드로이드는
              관성 중에 다시 터치하면 onMomentumScrollEnd를 보내지 않아 카운터가 0으로
              안 돌아오고 → 시간을 빠르게 돌린 뒤 아래(반복/프리셋)가 스크롤되지 않는
              버그를 만들었다. 그래서 잠금 자체를 없앴다. 휠과 ScrollView는 서로 다른
              영역이라 터치가 겹치지 않는다.
            */}
            <View style={styles.timeWheelRow}>
                {/*
                  선택 영역 하이라이트를 휠(오전/오후, 시, 분)마다 따로 그리면 각자
                  자기 폭만큼만 잘린 네모 3개가 따로따로 보인다. 그래서 하이라이트를
                  개별 WheelPicker 밖으로 빼서, 세 휠 + ":" 를 감싸는 이 안쪽 래퍼
                  (timeWheelInner — 폭이 내용물 크기만큼만 잡히는 relative 컨테이너)
                  기준으로 절대 위치를 잡아 하나의 이어진 직사각형 한 줄로 그린다.
                */}
                <View style={styles.timeWheelInner}>
                    <View pointerEvents="none" style={styles.timeSelectionOverlay} />
                    <WheelPicker
                        data={MERIDIEM_DATA}
                        selectedIndex={meridiemIndex}
                        onChange={handleMeridiemChange}
                        width={60}
                    />
                    <WheelPicker
                        data={HOUR_DATA}
                        selectedIndex={hourIndex}
                        onChange={handleHourChange}
                        // 마운트 시 실제 초기 rawIndex를 미리 받아 기준점을 정확히
                        // 잡는다 (없으면 사용자가 처음 이 휠을 돌릴 때 그 첫 이동분이
                        // 통째로 버려져서 1시간씩 밀려 저장되는 버그가 있었음).
                        onMount={(raw) => { hourRawRef.current = raw; }}
                        loop
                        width={50}
                    />
                    <Text style={styles.wheelColon}>:</Text>
                    <WheelPicker
                        data={MINUTE_DATA}
                        selectedIndex={minute}
                        onChange={handleMinuteChange}
                        loop
                        width={50}
                    />
                </View>
            </View>

            <ScrollView
                style={styles.content}
                contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 100 }]}
                keyboardShouldPersistTaps="handled"
            >
                {/* ── 반복 / 이름 ── */}
                <View style={styles.card}>
                    <View style={styles.row}>
                        <Text style={styles.rowLabel}>반복</Text>
                    </View>
                    <View style={styles.dayRow}>
                        {DAY_NAMES.map((label, index) => {
                            const active = days.includes(index);
                            return (
                                <TouchableOpacity
                                    key={label}
                                    style={[styles.dayButton, active && styles.dayButtonActive]}
                                    onPress={() => toggleDay(index)}
                                >
                                    <Text
                                        style={[
                                            styles.dayText,
                                            active && styles.dayTextActive,
                                            index === 0 && !active && { color: '#F87171' },
                                            index === 6 && !active && { color: '#60A5FA' },
                                        ]}
                                    >
                                        {label}
                                    </Text>
                                </TouchableOpacity>
                            );
                        })}
                    </View>
                    <View style={styles.chipRow}>
                        {DAY_PRESETS.map((preset) => {
                            const active = sameDays(days, preset.days);
                            return (
                                <TouchableOpacity
                                    key={preset.label}
                                    style={[styles.chip, active && styles.chipActive]}
                                    onPress={() => setDays(preset.days)}
                                >
                                    <Text style={[styles.chipText, active && styles.chipTextActive]}>
                                        {preset.label}
                                    </Text>
                                </TouchableOpacity>
                            );
                        })}
                    </View>

                    {/* 요일을 하나도 안 고르면 알람 앱처럼 1회성으로 동작함을 안내 */}
                    {days.length === 0 && (
                        <Text style={styles.oneTimeHint}>
                            반복 없음 · 다음 {time}에 한 번만 실행되고 자동으로 꺼져요
                        </Text>
                    )}
                </View>

                {/* ── 동작: 프리셋 ── */}
                <View style={styles.card}>
                    <View style={styles.row}>
                        <Text style={styles.rowLabel}>프리셋</Text>
                    </View>
                    <View style={styles.presetList}>
                        {presets.map((preset) => {
                            const active = preset.id === presetId;
                            return (
                                <TouchableOpacity
                                    key={preset.id}
                                    style={[styles.presetItem, active && styles.presetItemActive]}
                                    onPress={() => setPresetId(preset.id)}
                                >
                                    <MaterialCommunityIcons
                                        name={(preset.icon || 'blinds') as any}
                                        size={20}
                                        color={active ? '#6366F1' : colors.textSecondary}
                                    />
                                    <Text style={[styles.presetItemName, active && { color: '#4F46E5' }]}>
                                        {preset.name}
                                    </Text>
                                    <MaterialCommunityIcons
                                        name={active ? 'radiobox-marked' : 'radiobox-blank'}
                                        size={20}
                                        color={active ? '#6366F1' : colors.textDisabled}
                                    />
                                </TouchableOpacity>
                            );
                        })}
                    </View>
                </View>

                {/* ── 저장/취소 ── */}
                <View style={styles.buttonRow}>
                    <TouchableOpacity style={styles.cancelButton} onPress={onCancel}>
                        <Text style={styles.cancelButtonText}>취소</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.saveButton} onPress={handleSave}>
                        <MaterialCommunityIcons name="check" size={20} color="#FFFFFF" />
                        <Text style={styles.saveButtonText}>저장</Text>
                    </TouchableOpacity>
                </View>
            </ScrollView>
        </View>
    );
}

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { flex: 1 },
    scrollContent: { padding: spacing.md, gap: spacing.md },

    /* 시간 휠 */
    timeWheelRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: spacing.sm,
    },
    // 폭을 지정하지 않은 일반 row라 세 휠 + ":" 를 합친 딱 그만큼의 크기로만
    // 잡힌다(justifyContent로 가운데 정렬된 부모와 달리, 이 안쪽 래퍼 자체는
    // 내용물 크기만큼만 차지한다) — 그래야 아래 하이라이트의 left:0/right:0가
    // 화면 전체가 아니라 딱 이 시간 피커 영역에만 맞춰진다.
    timeWheelInner: {
        flexDirection: 'row',
        alignItems: 'center',
        position: 'relative',
    },
    // 휠 3개를 하나로 잇는 선택 영역 하이라이트 — 예전엔 휠마다 따로 그려서 잘린
    // 네모 3개로 보였는데, 이제 이 래퍼 하나에만 그려서 이어진 직사각형 한 줄이 된다.
    timeSelectionOverlay: {
        position: 'absolute',
        left: -8,
        right: -8,
        top: '50%',
        marginTop: -(ITEM_HEIGHT / 2),
        height: ITEM_HEIGHT,
        backgroundColor: 'rgba(99,102,241,0.07)',
        borderRadius: 10,
        borderTopWidth: 1,
        borderBottomWidth: 1,
        borderColor: 'rgba(99,102,241,0.15)',
    },
    wheelColon: {
        fontSize: 24,
        fontWeight: '700',
        color: colors.textSecondary,
        marginHorizontal: 2,
    },

    card: {
        backgroundColor: colors.surface,
        borderRadius: borderRadius.lg,
        padding: spacing.md,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.05,
        shadowRadius: 4,
        elevation: 2,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    rowLabel: {
        fontSize: typography.body.fontSize,
        fontWeight: '500',
        color: colors.text,
    },
    rowInput: {
        flex: 1,
        marginLeft: spacing.md,
        fontSize: typography.body.fontSize,
        color: colors.textSecondary,
        paddingVertical: 2,
    },
    divider: {
        height: 1,
        backgroundColor: colors.border,
        marginVertical: spacing.sm + 2,
    },

    /* 요일 */
    dayRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        marginTop: spacing.sm,
    },
    dayButton: {
        width: 36,
        height: 36,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: colors.surfaceVariant,
    },
    dayButtonActive: { backgroundColor: '#6366F1' },
    dayText: { fontSize: typography.bodySmall.fontSize, fontWeight: '600', color: colors.textSecondary },
    dayTextActive: { color: '#FFFFFF' },

    /* 칩 */
    chipRow: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
    chip: {
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.xs + 2,
        borderRadius: borderRadius.full,
        backgroundColor: colors.surfaceVariant,
    },
    chipActive: { backgroundColor: '#6366F1' },
    chipText: { fontSize: typography.caption.fontSize, fontWeight: '600', color: colors.textSecondary },
    chipTextActive: { color: '#FFFFFF' },
    oneTimeHint: {
        marginTop: spacing.sm + 2,
        fontSize: typography.caption.fontSize,
        color: colors.textSecondary,
    },

    presetList: { marginTop: spacing.sm, gap: spacing.xs },
    presetItem: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
        paddingVertical: spacing.sm + 2,
        paddingHorizontal: spacing.sm + 2,
        borderRadius: borderRadius.md,
    },
    presetItemActive: { backgroundColor: colors.tintPrimaryBg },
    presetItemName: { flex: 1, fontSize: typography.body.fontSize, fontWeight: '600', color: colors.text },

    /* 버튼 */
    buttonRow: { flexDirection: 'row', gap: spacing.md },
    cancelButton: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: spacing.md,
        borderRadius: borderRadius.lg,
        backgroundColor: colors.surfaceVariant,
    },
    cancelButtonText: {
        fontSize: typography.button.fontSize,
        fontWeight: '600',
        color: colors.textSecondary,
    },
    saveButton: {
        flex: 2,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: spacing.xs,
        paddingVertical: spacing.md,
        borderRadius: borderRadius.lg,
        backgroundColor: '#6366F1',
    },
    saveButtonText: {
        fontSize: typography.button.fontSize,
        fontWeight: '600',
        color: '#FFFFFF',
    },
    });
}
